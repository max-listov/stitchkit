import { type ZodObject, z } from 'zod';
import type { RuntimeContext } from '../../contract/runtime-context';
import { once } from '../../internal/once';
import { isRecord } from '../../internal/typed';
import { declaresDraft07, withDraft2020Keywords } from '../../json-schema/dialect';
import {
  assertKnownJsonSchemaKeywords,
  type ForeignSchemaDialect,
  mapSubschemas,
  REMOTE_STRIPPED_KEYWORDS,
} from '../../json-schema/keywords';
import { withServedFormats } from '../../json-schema/string-format';
import type { RuntimeToolDefinition } from '../runtime-tool';
import {
  markJsonSchemaObjectGuards,
  markRemoteSchemaVerdict,
} from '../schema/json-schema-origin';
import { ConnectionAuthorizationRequiredError } from './errors';
import { toRootZodObject } from './foreign-schema';
import {
  hasNonObjectKeywords,
  hasObjectKeywords,
  joinTopLevelAllOf,
  joinTopLevelUnion,
  prepareRootRef,
  resolveLocalRef,
} from './foreign-schema-join';
import { isPlainObjectDocument } from './foreign-schema-plain';

export type { ForeignSchemaDialect };

/** Options controlling dialect-aware foreign JSON Schema ingestion. */
export interface ForeignSchemaOptions {
  dialect?: ForeignSchemaDialect;
}

/** A connection's optional principal-scoped credential resolver. */
export type ConnectionTokenProvider = (
  context?: RuntimeContext,
) => string | undefined | Promise<string | undefined>;

interface TeardownTarget {
  teardown(): void;
}

/**
 * Resolve credentials for this invocation. No credential or authenticated
 * session is shared across mounts or principals. Authorization failure tears
 * down the client before propagating; the next call resolves credentials again.
 */
export async function withConnectionToken<T>(
  params: {
    instanceId: string;
    provider?: ConnectionTokenProvider;
    client?: TeardownTarget;
    context?: RuntimeContext;
  },
  body: (token: string | undefined) => Promise<T>,
): Promise<T> {
  const token = await params.provider?.(params.context);
  try {
    return await body(token);
  } catch (error) {
    if (error instanceof ConnectionAuthorizationRequiredError) {
      params.client?.teardown();
    }
    throw error;
  }
}

/**
 * A served document whose `$schema` is 2020-12 (or absent) while it is written in
 * draft-07 keywords says one thing and does another: the reader registers `$defs`
 * and then looks up `#/definitions/x`, and reads a tuple's `items` list as no
 * schema at all. Where the document says draft-07 it is consistent and is left alone.
 */
function reconcileDialect(schema: Record<string, unknown>): Record<string, unknown> {
  return declaresDraft07(schema.$schema) ? schema : withDraft2020Keywords(schema);
}

function normalizeForeignNode(node: unknown, dialect: ForeignSchemaDialect): unknown {
  if (!isRecord(node)) return node;
  const out = mapSubschemas(node, {
    schema: (child) => normalizeForeignNode(child, dialect),
    omit: (key) =>
      REMOTE_STRIPPED_KEYWORDS.has(key) ||
      (dialect !== 'openapi-3.0' && key === 'nullable'),
  });
  if (dialect !== 'openapi-3.0' && node.nullable === true) {
    if (typeof out.type === 'string') {
      if (out.type !== 'null') out.type = [out.type, 'null'];
      if (Array.isArray(out.enum) && !out.enum.includes(null))
        out.enum = [...out.enum, null];
      return out;
    }
    if (Array.isArray(out.type)) {
      if (!out.type.includes('null')) out.type = [...out.type, 'null'];
      if (Array.isArray(out.enum) && !out.enum.includes(null))
        out.enum = [...out.enum, null];
      return out;
    }
    if (Array.isArray(out.anyOf)) {
      return { ...out, anyOf: [...out.anyOf, { type: 'null' }] };
    }
    return { anyOf: [out, { type: 'null' }] };
  }
  return out;
}

function isObjectJsonSchema(
  root: Record<string, unknown>,
  node: Record<string, unknown>,
  seen = new Set<string>(),
): boolean {
  if (typeof node.$ref === 'string') {
    const resolved = resolveLocalRef(root, node, seen);
    return resolved !== undefined && isObjectJsonSchema(root, resolved, seen);
  }
  if (node.type !== undefined) return node.type === 'object';
  if (hasObjectKeywords(node)) return true;
  if (Array.isArray(node.allOf) && node.allOf.length > 0) {
    const branches = node.allOf.filter(isRecord);
    if (
      branches.some((branch) => branch.type !== undefined && branch.type !== 'object')
    ) {
      return false;
    }
    return branches.some((branch) => isObjectJsonSchema(root, branch, new Set(seen)));
  }
  return false;
}

function isUnconstrainedRoot(schema: Record<string, unknown>): boolean {
  return (
    schema.type === undefined &&
    schema.$ref === undefined &&
    !Array.isArray(schema.allOf) &&
    !Array.isArray(schema.oneOf) &&
    !Array.isArray(schema.anyOf) &&
    !hasObjectKeywords(schema) &&
    !hasNonObjectKeywords(schema)
  );
}

interface PreparedForeignSchema {
  readonly joined: Record<string, unknown>;
  readonly defaultTarget: 'openapi-3.0' | 'draft-7' | 'draft-2020-12';
}

function prepareForeignSchema(
  schema: Record<string, unknown>,
  dialect: ForeignSchemaDialect,
): PreparedForeignSchema | undefined {
  assertKnownJsonSchemaKeywords(schema, dialect);
  const reconciled = dialect === 'openapi-3.0' ? schema : reconcileDialect(schema);
  const normalized = normalizeForeignNode(reconciled, dialect);
  if (!isRecord(normalized)) return undefined;
  const refPrep = prepareRootRef(normalized);
  let joined = joinTopLevelAllOf(refPrep.schema, refPrep.schema, refPrep.seen);
  joined = joinTopLevelUnion(joined, joined, refPrep.seen);
  if (
    joined.type === undefined &&
    joined.$ref === undefined &&
    !hasNonObjectKeywords(joined) &&
    hasObjectKeywords(joined)
  ) {
    joined = { type: 'object', ...joined };
  }
  const defaultTarget =
    dialect === 'openapi-3.0'
      ? 'openapi-3.0'
      : declaresDraft07(joined.$schema)
        ? 'draft-7'
        : 'draft-2020-12';
  return { joined, defaultTarget };
}

/**
 * A schema that a server listed. What Zod would refuse is refused when this is made; the Zod schema
 * is built when it is first read.
 */
export interface ListedSchema {
  readonly read: () => ZodObject;
  /** The names of its fields, when they are known without the Zod schema. */
  readonly fields?: readonly string[];
}

function listedSchema(prepared: PreparedForeignSchema, refusal: string): ListedSchema {
  const { joined, defaultTarget } = prepared;
  const read = once(() => {
    const parsed = z.fromJSONSchema(withServedFormats(joined), { defaultTarget });
    const recovered = toRootZodObject(parsed, joined);
    if (!recovered) throw new Error(refusal);
    markJsonSchemaObjectGuards(recovered);
    markRemoteSchemaVerdict(recovered);
    return recovered;
  });
  const definitions = defaultTarget === 'draft-2020-12' ? '$defs' : 'definitions';
  if (!isPlainObjectDocument(joined, definitions)) {
    read();
    return { read };
  }
  return {
    read,
    fields: isRecord(joined.properties) ? Object.keys(joined.properties) : [],
  };
}

/**
 * The input of a discovered tool as a `ZodObject`, keeping root object keywords
 * (`allOf`, `minProperties`, `maxProperties`, `propertyNames`, `patternProperties`,
 * `oneOf`/`anyOf`) intact. Absent or unconstrained schemas yield a permissive object;
 * irreconcilable or non-object schemas throw cleanly instead of degrading silently.
 */
export function listedInputSchema(
  schema: Record<string, unknown> | undefined,
  options: ForeignSchemaOptions = {},
): ListedSchema {
  const anything: ListedSchema = { read: once(() => z.looseObject({})), fields: [] };
  if (!schema || Object.keys(schema).length === 0) return anything;
  const prepared = prepareForeignSchema(schema, options.dialect ?? '2020-12');
  if (!prepared) return anything;
  if (isUnconstrainedRoot(prepared.joined)) {
    const empty = z.looseObject({});
    markRemoteSchemaVerdict(empty);
    return { read: () => empty, fields: [] };
  }
  return listedSchema(prepared, 'Tool input JSON Schema must be an object schema');
}

/**
 * The output of a discovered tool as a `ZodObject` via `toRootZodObject`.
 * Refuses empty, unconstrained, or non-object schemas while preserving root object
 * keywords (`readOnly`, `minProperties`, `patternProperties`, `additionalProperties`)
 * and MCP re-export metadata.
 */
export function listedOutputSchema(
  schema: Record<string, unknown>,
  options: ForeignSchemaOptions = {},
): ListedSchema {
  const refusal = 'Output JSON Schema must be an object schema';
  if (Object.keys(schema).length === 0) throw new Error(refusal);
  const prepared = prepareForeignSchema(schema, options.dialect ?? '2020-12');
  if (!prepared || !isObjectJsonSchema(prepared.joined, prepared.joined))
    throw new Error(refusal);
  return listedSchema(prepared, refusal);
}

/** Normalise a tool name into the characters every provider accepts. */
export function sanitizeToolName(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || 'operation';
}

/** One discovered tool the mount could not turn into a definition. */
export interface SkippedConnectionTool {
  connection: string;
  tool: string;
  reason: string;
}

export type ConnectionToolSkipReporter = (skipped: SkippedConnectionTool) => void;

/** Default report: name the tool and the reason, and keep the connection. */
export function reportSkippedConnectionTool(skipped: SkippedConnectionTool): void {
  console.warn(
    `[stitchkit] connection "${skipped.connection}": tool "${skipped.tool}" not mounted — ${skipped.reason}`,
  );
}

/**
 * Build one definition per discovered entry, surviving the ones that cannot be
 * built. A mount is all-or-nothing only if it is written that way, and a foreign
 * surface of two hundred tools should not be lost to one unconvertible schema —
 * the refusal is reported and named, which is what a caller can act on.
 */
export function mountToolsTolerantly<TEntry>(
  entries: readonly TEntry[],
  connection: string,
  nameOf: (entry: TEntry) => string,
  build: (entry: TEntry) => RuntimeToolDefinition,
  onSkipped: ConnectionToolSkipReporter,
): RuntimeToolDefinition[] {
  const mounted: RuntimeToolDefinition[] = [];
  for (const entry of entries) {
    try {
      mounted.push(build(entry));
    } catch (error) {
      onSkipped({
        connection,
        tool: nameOf(entry),
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return mounted;
}
