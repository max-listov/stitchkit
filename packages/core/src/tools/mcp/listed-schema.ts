import type { StandardSchemaWithJSON } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { toJsonSchemaReadonly } from '../../json-schema/json-schema';
import { freezeToolJsonSchema, type ToolPresentationSchema } from '../schema/flatten';
import { localVerdict } from '../schema/json-schema-origin';
import { presentationMetadata } from '../schema/presentation';

/**
 * The schemas a tool is registered with on the MCP SDK.
 *
 * A stateless handler registers every tool on a fresh server for each request, and the SDK
 * converts each schema again for each `tools/list`. Neither depends on the request, so both are
 * kept here for as long as the document or the schema they were made from lives: a prepared
 * surface pays for them once. Nothing of a request, an identity or a server is kept.
 */
const listedInputs = new WeakMap<ToolPresentationSchema, StandardSchemaWithJSON>();
const listedOutputs = new WeakMap<z.ZodType, StandardSchemaWithJSON>();

const LISTED_TARGET = 'draft-2020-12';

type Convert = StandardSchemaWithJSON['~standard']['jsonSchema']['input'];

/** Convert once for the dialect MCP lists in; a conversion that throws is not kept. */
function convertedOnce(convert: Convert): Convert {
  let listed: Record<string, unknown> | undefined;
  return (options) => {
    if (options.target !== LISTED_TARGET || options.libraryOptions !== undefined)
      return convert(options);
    // Every later request answers with this same document, so nothing may write to it.
    listed ??= freezeToolJsonSchema(convert(options));
    return listed;
  };
}

/** The carrier as the SDK reads it: the checks of `schema`, and its conversion done once. */
function listedSchema(schema: z.ZodType): StandardSchemaWithJSON {
  const { version, vendor, validate, jsonSchema } = schema['~standard'];
  return Object.freeze({
    '~standard': Object.freeze({
      version,
      vendor,
      validate,
      jsonSchema: Object.freeze({
        input: convertedOnce(jsonSchema.input),
        output: convertedOnce(jsonSchema.output),
      }),
    }),
  });
}

/** What `tools/list` shows for a prepared input document; the runner checks the arguments. */
export function mcpInputSchema(document: ToolPresentationSchema): StandardSchemaWithJSON {
  let listed = listedInputs.get(document);
  if (!listed) {
    listed = listedSchema(z.looseObject({}).meta(presentationMetadata(document)));
    listedInputs.set(document, listed);
  }
  return listed;
}

/**
 * Wrap a tool's `outputSchema` for the MCP SDK: advertise the canonical JSON
 * Schema (preserving served format names via `toJsonSchema`) while deferring
 * remote-owned format/union verdicts through `localVerdict` so `McpServer`'s
 * `validateToolOutput` never rejects valid remote outputs such as `uri-reference`.
 */
export function mcpOutputSchema(schema: z.ZodType): StandardSchemaWithJSON {
  let listed = listedOutputs.get(schema);
  if (!listed) {
    const presented = presentationMetadata(toJsonSchemaReadonly(schema, 'output'));
    listed = listedSchema(
      z
        .unknown()
        .superRefine((value, ctx) => {
          const parsed = schema.safeParse(value);
          if (parsed.success) return;
          const refused = localVerdict(schema, parsed.error);
          if (!refused) return;
          for (const issue of refused.issues) {
            const raw: Record<string, unknown> = {};
            ctx.addIssue(Object.assign(raw, issue));
          }
        })
        .meta(presented),
    );
    listedOutputs.set(schema, listed);
  }
  return listed;
}
