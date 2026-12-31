---
title: "ADR 0437 — A small client takes only the parts it uses"
description: "The parts that a client of every program needs have small entrypoints of their own. createBoundedAdmission reads its policy without Zod, and one test holds it to the schema."
type: decision
status: accepted
created: 2026-12-30
updated: 2026-12-30
---

# ADR 0437 — A small client takes only the parts it uses

**Relations:** Builds on [ADR 0118](0118-operation-capacity-belongs-to-the-underlying-work.md), [ADR 0433](0433-a-unix-client-loads-without-the-server.md). Serves **I3**, **I8**.

## Context

A client that every program of a family loads took `createBoundedAdmission` from `stitchkit/application`. That one function brought the kernel, the journals and Zod: about 37 800 objects of memory, where the rest of the client needed 2 800. Zod alone is about 7 400.

## Decision

1. `stitchkit/application/admission` exports `createBoundedAdmission`, its two errors and its types. `stitchkit/application` exports the same function.
2. The function reads its policy without Zod. The schemas stay in `stitchkit/application`, for a policy that comes from a file, and the types still come from them.
3. The rule is then written twice. One test hands some hundred policies to both and asks for the same answer.
4. Three more parts of that client needed only an entrypoint, because their modules never loaded Zod: `stitchkit/program/folders` with `programFolders`, `stitchkit/streams` with the readers of bodies, NDJSON and events, and `stitchkit/primitives/errors` with the causes and the code of a thrown value. Copies of them in the client can go.
5. A policy that is refused is a `TypeError` that names the field. It was a `ZodError`.

## Rejected

- **The line reader behind `parseNDJSON` as an export.** It gives raw lines and takes its options by position. `parseNDJSON` and `createNDJSONDecoder` are the same reader with the limit, the final line and the signal by name.
- **Two functions, one with Zod.** One name would have two behaviours, and a fix would have to be made twice.
- **`zod/v4/core`.** It alone brings 4 600 objects.
