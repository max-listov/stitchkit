---
title: "ADR 0372 — A named schema stands once in an OpenAPI document"
description: "generateOpenApiDocument moves the definitions of a converted schema to components.schemas and points every reference at them, because a reference is read from the root of the document."
type: decision
status: accepted
amends: ["0018"]
created: 2026-12-22
updated: 2026-12-22
---

# ADR 0372 — A named schema stands once in an OpenAPI document

**Relations:** Serves **I1**, **I3**. Amends [ADR 0018](0018-openapi-generation.md).

## Context

Zod writes a schema with an `id`, and a recursive one, as `$ref: "#/$defs/User"` beside a `$defs` of the same conversion. The generator placed that result inside an operation as it was. A reader of OpenAPI resolves the pointer from the root of the document, where there is no `$defs`, so every such reference led nowhere. An input with an `id` converts to a bare reference, so a query lost its parameters and a required body was declared optional.

## Decision

1. Every definition moves to `components.schemas`, and each reference follows it.
2. A name belongs to a schema and everything it leads to. A response closes an object that its request leaves open; that alone does not split a schema, and the open form stands for both. When the sides do differ, because of a default for example, the response keeps the name and the request gets `UserInput`. Other schemas under one name get a number.
3. A recursive schema without a name becomes a component called `Schema`.
4. The rest stays inlined. An author asks for a shared schema by naming it.
5. The move happens after `includeMethod`, so a hidden operation leaves nothing in the shared section.
6. Whoever reads the fields of a schema follows the reference first, in both dialects: `jsonSchemaFields`, which the CLI help uses as well, and the check of path parameters.

## Consequences

- A document with named schemas changes: it is smaller, and its references resolve.
- A document without them stays as it was.
