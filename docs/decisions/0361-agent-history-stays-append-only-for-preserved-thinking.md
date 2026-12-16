---
title: "ADR 0361 — Agent history stays append-only for models with preserved thinking"
description: "Keep the request prefix that earlier thinking was signed over: tool calls return to their emitted position, system messages after the first turn stay in messages, deferred tools are declared with defer_loading and tool_reference, and a history cut drops the thinking it invalidated."
type: decision
status: accepted
amends: ["0360"]
created: 2026-12-16
updated: 2026-12-16
---

# ADR 0361 — Agent history stays append-only for models with preserved thinking

**Relations:** Amends [ADR 0360](0360-deferred-agent-tools-accumulate-per-run.md) (on Anthropic, a deferred tool is declared outside the checked prefix and stays declared after eviction). Serves **I4**, **I8**, **I9**, **I10**.

## Context

Claude models with preserved thinking sign each thinking block over everything before it: `system`, `tools`, earlier messages, and the order of the blocks in its own turn. A replayed block whose prefix changed is refused with a 400 on Claude Fable 5.2 and may be refused on Opus, Sonnet and Haiku 5.5 ([prefix checks](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks)).

The agent loop broke that prefix in four ways: client tool calls were appended after all reasoning of their step, so `[thinking, tool_use, thinking, tool_use]` returned as `[thinking, thinking, tool_use, tool_use]`; a `role: 'system'` message anywhere in history was lifted into `system`; a tool found by search was added to `tools`; and compaction or the token budget removed the messages a kept turn's thinking was signed over.

## Decision

1. **A tool call keeps the position the provider emitted it at**, in the next request of the run and in the stored message.
2. **A system message after the first turn stays in `messages`.** It goes after the user turn it stands in or before, the only place the API takes one. `AnthropicRequestPolicy.systemMessages: 'top-level'` restores lifting for models that accept no system message mid-conversation. The driver holds no model table (ADR 0002), so the application names those models.
3. **Found tools are declared outside the prefix.** `prepareStep` may return `deferredTools`: every tool a search receipt in `messages` names, from any run of the surface, evicted or not. `anthropicProvider` sends them with `defer_loading: true` and encodes the receipt as `tool_reference` blocks, which the API expands in place. `activeTools` alone still decides what may execute, so a call to an evicted tool becomes a search round as before. An application filter over `activeTools` withholds the declaration too. Other drivers read `tools` and are unchanged.
4. **A cut drops the thinking it invalidated.** Turns older than the newest summary, and kept turns after a budget eviction, are sent without Claude reasoning, native or routed. The turn in progress keeps its own, and other providers' reasoning is untouched.

## Alternatives

- **Send `prefix_mismatch_behavior: 'drop_block'` by default.** It hides the change instead of removing it, needs a beta header, and is refused with thinking off. It stays an explicit policy for prefixes the application changes itself: dynamic prompt sections, state slots, `prepareStep.instructions`.
- **`tool_addition` system messages.** They need a beta header and the position of each change, which a stateless driver does not have. A search result already stands at that position.

## Consequences

- On Anthropic, eviction stops a tool from executing but no longer removes its definition from the context: it stays where the search result put it until compaction removes that result. `maxSchemaBytes` bounds the active set, not the history.
- The model no longer sees the receipt's JSON on Anthropic once its tools are declared; it sees the definitions themselves.
- **Breaking** for callers who send system messages mid-conversation to a model that refuses them; documented in `CHANGELOG.md` and `docs/guide/upgrading.md`.
