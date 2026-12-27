---
title: "ADR 0412 — Agent instructions load per run and survive compaction"
description: "loadAgentInstructions replaces createAgentHarnessFileResources with per-run rule snapshots, receipt-only read_skill, two cached system blocks, durable opened-skill restoration, and loud refusals."
type: decision
status: accepted
amends: ["0130", "0131"]
created: 2026-12-26
updated: 2026-12-26
---

# ADR 0412 — Agent instructions load per run and survive compaction

**Relations:** Serves **I8**, **I9**, **I15**. Amends [ADR 0130](0130-headless-harness-composes-the-agent-runtime.md) and [ADR 0131](0131-harness-leaves-preserve-canonical-agent-identity.md).

## Context

`createAgentHarnessFileResources` cached one discovery pass across runs, returned full skill
bodies inside `read_resource` tool results, and placed every loaded resource in one dynamic
prompt section. In real conversations this created four defects:

1. Editing a rule file between turns never reached the model until the host process restarted.
2. Putting skill bodies inside tool-result messages inflated conversation history and lost the
   skill text as soon as history compaction replaced older turns with a summary.
3. Appending opened skills into the same system block as the base rules invalidated the entire
   provider prompt cache on the very first skill read.
4. Optional or malformed instruction sources were easy to swallow silently or truncate halfway,
   letting an agent start without the rules the operator required.

## Decision

Replace `createAgentHarnessFileResources`, `read_resource`, and `HeadlessAgentHarnessConfig.resources`
on `stitchkit/agent-runtime/harness` with `loadAgentInstructions` and `read_skill`.

1. **One immutable snapshot per run.** Applications call `loadAgentInstructions` once per run so
   updated rule files and skill catalogs arrive automatically on the next turn without changing
   mid-run. `revision` digests the rules and catalog; `rules`, `catalog`, `skipped`, and `opened()`
   carry audit-safe metadata (`path`, `sha256`, `bytes`) without file text. `SKILL.md` reads
   always serve the snapshot captured at load time, while relative files inside a skill folder are
   read fresh from disk with their exact `sha256` and cached for the rest of that run.
2. **Receipt instead of body text.** `read_skill({ name, file? })` requires opening `SKILL.md`
   before any relative file in that skill folder and returns only a receipt (`skill`, `file`,
   `path`, `sha256`, `bytes`, `revision`, `files`). The full text is injected into the next step's
   system instructions instead of the tool result, so conversation history stays small and prompt
   truncation cannot drop an opened skill.
3. **Two system blocks with a cache breakpoint between them.** `systemMessages()` emits the
   stable block (application `preamble`, loaded rules, and skill catalog) with
   `cacheControl: { type: 'ephemeral' }` by default, and places opened skill bodies plus optional
   per-step framing in a second system message after the breakpoint. Opening a skill never
   invalidates the cached stable prefix.
4. **Durable restoration across compaction.** `restore(messages, persisted)` reopens previously
   opened skills in their current on-disk versions. Because store compaction removes compacted
   turns from `snapshot.messages`, `createHeadlessAgentHarness` records opened skills in a
   conversation state slot (`harness.opened-skills`) and scans the event log only once a `summary`
   message is present (doing zero extra store or event-log reads when `instructions` is omitted or
   before compaction). Skills that disappear from disk stay recorded, are reported in
   `AgentHarnessProfileEvent.instructions.missing` on every run, and reopen automatically if the
   file returns.
5. **Loud refusal, never silent skipping.** Missing required rules or skill directories,
   unreadable/empty/binary/oversized files (even with `optional: true`), malformed frontmatter,
   duplicate rule paths or skill names, `..` traversal, hidden paths, and symlinks pointing
   outside the skill folder all fail with `AgentInstructionError` naming the code, path, and
   reason before any model request is made. Symlinks resolving within the same skill folder are
   allowed. Only non-skill entries inside a skills directory (no `SKILL.md`) are skipped and
   explicitly named in `skipped`.

## Rejected

- **Keeping `createAgentHarnessFileResources` beside `loadAgentInstructions`.** Two resource
  loaders and two skill-reading tools (`read_resource` and `read_skill`) violate I8; one clean
  replacement ships with a mechanical migration in `docs/guide/upgrading.md`.
- **Restoring skills only from `snapshot.messages`.** Destructive history compaction
  (`replaceCompactedRange`) deletes the original `read_skill` tool calls, so the next run would
  silently forget opened skills without a durable state slot.
- **Scanning the event log on every run unconditionally.** Reading every event on a harness
  without `instructions`, or before any compaction has occurred, adds avoidable store I/O on the
  common uncompacted path.
