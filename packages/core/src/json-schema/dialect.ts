import { setOwnMember } from '../internal/own-member';
import { isRecord } from '../internal/typed';
import { mapSubschemas } from './keywords';

const DRAFT_07_MARKER = 'draft-07';

/** Draft-07 keeps reusable subschemas in `definitions`; 2020-12 renamed it `$defs`. */
const DRAFT_07_KEYWORD = 'definitions';
const DEFS_KEYWORD = '$defs';

/** True when a document says, in its own `$schema`, that it is draft-07. */
export function declaresDraft07(dialect: unknown): boolean {
  return typeof dialect === 'string' && dialect.includes(DRAFT_07_MARKER);
}

function rewriteDefinitionPointers(
  schema: Record<string, unknown>,
): Record<string, unknown> {
  const rewritten = mapSubschemas(schema, { schema: rewriteDefinitionPointers });
  const pointer = rewritten.$ref;
  if (typeof pointer === 'string' && pointer.startsWith(`#/${DRAFT_07_KEYWORD}/`)) {
    rewritten.$ref = `#/${DEFS_KEYWORD}/${pointer.slice(`#/${DRAFT_07_KEYWORD}/`.length)}`;
  }
  return rewritten;
}

/**
 * Spell every positional array the 2020-12 way. Draft-07 writes a tuple as an
 * `items` list with the rest in `additionalItems`; 2020-12 writes it as
 * `prefixItems` with the rest in `items`, and an `items` list is not a schema
 * there at all. The walk follows schema keywords only, so a `default`, `const`
 * or a property that happens to be called "items" is left as written.
 */
function withPositionalItems(schema: Record<string, unknown>): Record<string, unknown> {
  const rewritten = mapSubschemas(schema, { schema: withPositionalItems });
  const { items, additionalItems } = rewritten;
  if (!Array.isArray(items)) return rewritten;
  const positional: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(rewritten)) {
    if (key === 'items') positional.prefixItems = items;
    else if (key !== 'additionalItems') setOwnMember(positional, key, child);
  }
  if (additionalItems !== undefined) positional.items = additionalItems;
  return positional;
}

/**
 * Write a document in the keywords of 2020-12, the dialect an MCP client reads
 * tool schemas in. Two draft-07 keywords mean something else there or nothing:
 * reusable subschemas move from `definitions` to `$defs` with their pointers,
 * and a tuple's `items` list becomes `prefixItems`.
 *
 * A document that names one dialect and uses another's keyword is not a style
 * question: a reader registers subschemas from the keyword its dialect declares
 * and cannot resolve `#/definitions/x`, and a reader that validates the schema
 * itself refuses an `items` list and drops the whole tool.
 *
 * Only the top-level `definitions` moves. A `definitions` deeper in the
 * document may be a property literally called "definitions", and guessing which
 * is worse than leaving it where the author put it.
 */
export function withDraft2020Keywords(
  schema: Record<string, unknown>,
): Record<string, unknown> {
  const positional = withPositionalItems(schema);
  const definitions = positional[DRAFT_07_KEYWORD];
  if (!isRecord(definitions) || DEFS_KEYWORD in positional) return positional;
  const moved: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(positional)) {
    if (key === DRAFT_07_KEYWORD) continue;
    setOwnMember(moved, key, value);
  }
  moved[DEFS_KEYWORD] = definitions;
  return rewriteDefinitionPointers(moved);
}
