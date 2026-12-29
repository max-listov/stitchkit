---
title: "ADR 0424 — A listed tool builds its schemas when they are read"
description: "A mount checks the JSON Schemas a server listed and builds the Zod schemas of a tool on first use. What Zod might refuse is still built at the mount, so a tool that cannot be built is named there."
type: decision
status: accepted
created: 2026-12-29
updated: 2026-12-29
---

# ADR 0424 — A listed tool builds its schemas when they are read

**Relations:** Serves **I1**, **I3**.

## Context

`mountConnections` turned the input and the output of every tool of a server into Zod schemas. A CLI mounts the whole catalog and runs one command, or prints a list of names. With 382 tools of a consuming project that took more than a second of processor time, and the CLI then turned the schemas back into JSON to read the names of their fields.

A tool whose schema cannot be built is named and left out when the connection is mounted. An application decides on that report what to offer. If building simply moved to the first use, that report would come from the middle of a call, for a tool that was offered already.

## Decision

1. **`input`, `output` and `shown` of a listed tool are built when they are first read,** and once.
2. **Only a document that Zod is known to read waits.** `isPlainObjectDocument` lists the keywords and the forms that are read for certain. Any other document is built at the mount, as before, and is reported there when it fails. A keyword that is missing from the list costs time and never a tool.
3. **What is asked of every tool is answered from the document:** the name, the description, the size of its schemas and the names of its fields.
4. **An order of arguments can be named by a rule.** `positionals: 'required-first'` is worked out for the command that is used. A list of names is checked at the start, and an application that made one for each tool had to read every schema.

## Consequences

- With that catalog, mounting takes 340–400 ms and no longer 1060, and `--help` 13–20 ms and no longer 190. What is left is reading and checking three megabytes of JSON.
- A copy of a definition, `{ ...tool, name }`, reads every field and so builds the schemas of that tool.
- A made-up catalog said less than a real one. In the made-up one every document could wait. In the real one 104 documents had `propertyNames`, which the list did not know, and mounting was hardly faster. Measure a change of the list on a catalog somebody uses.

## Rejected

- **To build everything later and report a failure on first use.** A tool would be offered and then fail.
- **A list of what Zod refuses.** A new refusal in Zod would be found by the person who calls the tool.
- **To keep built schemas on disk.** A Zod schema has functions in it and cannot be written down.
