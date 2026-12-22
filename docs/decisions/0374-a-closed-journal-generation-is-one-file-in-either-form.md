---
title: "ADR 0374 — A closed journal generation is one file in either form"
description: "createDiagnosticJournal can keep closed generations as gzip; the active file stays plain, plain and compressed generations live side by side, and compression never ends or delays the journal."
type: decision
status: accepted
created: 2026-12-22
updated: 2026-12-22
---

# ADR 0374 — A closed journal generation is one file in either form

**Relations:** Serves **I9**, **I10**, **I13**. Extends [ADR 0134](0134-diagnostic-journal-is-bounded-local-evidence.md) and [ADR 0219](0219-journal-damage-is-data-and-io-failure-is-failure.md).

## Context

A journal is bounded by the size and the number of its files. A consuming project that had to keep an audit within a fifth of its size could only keep a fifth of the history. JSONL packs about eight times. It could not be packed from outside: rotation moves only the names it knows, so a file with another name leaves the shift, the retention and the reader.

## Decision

1. A generation has a number and one of two forms, plain or gzip. Everything that names generations knows both, also when compression is off, so the option can change over an existing directory.
2. The active file is never compressed. A torn tail stays readable with any tool, and an append stays an append.
3. Gzip, because `node:zlib` has it in every supported Node; zstd came in 22.15 and saves about a tenth more. The form is in the file name, so another one can be added.
4. Compression runs beside the writer and shares only the naming with it. The original is removed after its archive is on the disk under its own name. When both forms are there the original wins: it was whole before the archive was begun.
5. A failure of compression is a failure phase that does not end the journal. A disk without room for the archive still has the generation, and the journal still writes.
6. A damaged archive is data, as a damaged row is (ADR 0219): the frames before the damage, then an anomaly.
7. `listDiagnosticJournalFiles` names the files. Before, a reader could build the names from `maxFiles`; with two forms that would be a guess in every consumer.

## Consequences

A start unpacks every compressed generation to check its end, because gzip has no way to seek. Writing the tail's place into the archive was left out: it would be a second record of the same fact, and the file would no longer be plain gzip that `zcat` reads.
