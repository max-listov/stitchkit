---
title: A one-way snapshot and a Swift projection of existing contracts
description: Share a single state schema across an application socket, a browser and a generated Foundation client.
type: decision
status: accepted
amendedBy: ["0371"]
created: 2026-12-12
updated: 2026-12-12
---

# 0358 — A one-way snapshot and a Swift projection of existing contracts

## Context

A native application can consume a complete state frame on an existing
WebSocket. Hand-maintained paths and Codable models can drift independently
of TypeScript. Reading the initial state before registering a listener also
leaves a gap in which a publication can be lost.

## Decision

Use one static route with one Zod schema and a byte limit. The application
authenticates and authorizes each upgrade, supplies the source and socket,
and ends a session on revocation. Subscribe synchronously before reading.
Coalesce pending updates into one complete value while the writer drains.
Each connection starts fresh. This adapter has no rooms, command protocol,
retries, event log or transport negotiation. Socket.IO remains the owner of
bidirectional realtime.

Project selected HTTP methods and these same snapshots into Swift using
the shared JSON Schema converter, route parser and HTTP input convention.
Retain the distinction between an absent field and explicit null during
encoding and decoding.
(amended by ADR 0371: in types that inputs use; a type that only answers use
reads both as `nil`.) Refuse ambiguous shapes and stale projections.
(amended by ADR 0371: a union is accepted when its JSON tells the variants
apart, and unknown enum values and variants are kept, not refused.)
The application injects its request authorization and transport.
(amended by ADR 0371: through one `StitchTransport` protocol; snapshots have a
client of their own.)

## Consequences

There is no gap-free history guarantee. A snapshot replaces prior state.
Do not use the feed for deltas or irreversible events. The generated models
describe wire shapes and do not execute arbitrary Zod refinements. A native
build can compare the generated source byte-for-byte before compilation.
