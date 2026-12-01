---
title: "ADR 0342 — A later turn sends what the tool showed the model"
type: decision
status: accepted
created: 2026-12-02
updated: 2026-12-02
---

# ADR 0342 — A later turn sends what the tool showed the model

**Relations:** Builds on [ADR 0336](0336-agent-runtime-owns-its-step-loop-behind-one-model-port.md) (the runtime owns its step loop and its history). Serves **I13**, **I15**.

## Context

A tool's `toModelOutput` decides what the model reads of its output. The runtime called it twice with two different values: in the live step with the tool's raw output, and on every later turn — when history is projected from the store — with the JSON form of that output the run had recorded. A `Date` is a string there and a field left `undefined` is gone.

So a `toModelOutput` written against the type it is given, `({ output }) => output.at.toISOString()`, passed the first turn and failed the second as `runtime_failure`. A mounted presenter over an output schema with `z.date()` did not fail: its schema refused the recorded string, and the model silently read `JSON.stringify` of the output instead of the presenter's text. Either way the model was shown one thing in the step and another afterwards, and a deploy that changed a `toModelOutput` rewrote what every earlier turn said.

## Decision

The run records what `toModelOutput` showed the model, beside the tool result: `tool-result.modelOutput`. A later turn sends that again and does not call `toModelOutput` a second time.

- The recorded form is JSON throughout (`AgentRecordedToolModelOutputSchema`): every form of `AgentToolModelOutput` but a `content` holding a `file` part. A file's bytes and `URL` belong to the tool; such an output is not recorded.
- A record without `modelOutput` — written before the field, holding a file part, or branched — is presented anew through `toModelOutput` from the JSON form of its output, as before. A branch drops the field on purpose: what the source showed its model names the source's identities as free text, which cannot be rekeyed.
- `resolveToolModelOutput` still runs first: it is the host's explicit way to present a recorded result differently.
- A tool without `toModelOutput` records nothing extra: the live step and a later turn derive the model's copy from the recorded output by one function, so a string output is `text` in both.
- `modelOutput` is the runtime's record. No engine says it and it does not cross the executor ↔ server wire: an executor message part is every block of a message part with the tool result without it.

## Alternatives

- **Give `toModelOutput` the JSON form in the live step too**, and type `output` as JSON. One shape everywhere, and a mistake shows in the first step. Refused: it breaks `stitchkit/tools` and `stitchkit/agent-runtime` for every tool with a `toModelOutput`, a presenter over `z.date()` fails in the first step instead of the second, and history still changes whenever the function does.
- **Document the two shapes and leave them.** Refused: the defect stays, and it is the kind a type check cannot see.

## Consequence

- History is what the model read: it does not change when a `toModelOutput` changes, and a provider's prompt cache over earlier turns stays valid across such a deploy. Re-presenting old results is an explicit act, through `resolveToolModelOutput`.
- A run record grows by the model output of each tool that has a `toModelOutput` — text the model was sent anyway.
- An older reader drops the field and presents the record as it always did; no migration.
- `packages/core/tests/agent-runtime-tool-model-output-record.test.ts` holds both turns, the presenter, the record without the field, the file part, the branch and the wire.
