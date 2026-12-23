/**
 * Output envelope inspection for `schemaRatchet` (`computeToolSurfaceRatchet`).
 *
 * Inspects JSON Schema produced by `toJsonSchema(schema, 'output', 'any')` across
 * plain object outputs, `anyOf`/`oneOf` union branches, `allOf` intersections, and
 * local RFC 6901 `$ref` pointers (with path-scoped cycle protection):
 *
 * 1. Bare array root (including `$ref` / `anyOf` / `oneOf` / `allOf` array branches)
 *    is refused (`root output must be an object envelope, not a bare array`).
 * 2. List operations (`mustBeListEnvelope`) must expose at least one root object
 *    branch with an array `items` property (existential over union branches so
 *    result-or-error unions pass when the success branch is a list envelope).
 * 3. Any root object branch carrying an array `items` property — regardless of
 *    `isListOperation` — may carry only that one array at its root.
 * 4. Any root object branch carrying an array `items` property — regardless of
 *    `isListOperation` — must name its pagination cursor `nextCursor`, never
 *    `cursor`, `hasMore`, or `result`.
 */
import type { z } from 'zod';
import { compareCodeUnits } from '../internal/canonical-json';
import { setOwnMember } from '../internal/own-member';
import { isRecord } from '../internal/typed';
import { toJsonSchema } from '../json-schema/json-schema';

type JsonSchemaNode = Record<string, unknown>;
type PropertyMap = Record<string, unknown>;

const FORBIDDEN_LIST_CURSOR_KEYS = ['cursor', 'hasMore', 'result'] as const;
const EMPTY_VISITING: ReadonlySet<string> = new Set();
const MAX_COMBINED_BRANCHES = 64;
const ARRAY_INDEX_PATTERN = /^(?:0|[1-9]\d*)$/;

function unescapeRawPointerSegment(segment: string): string {
  return segment.replaceAll('~1', '/').replaceAll('~0', '~');
}

function decodePointerSegment(segment: string): string {
  let decoded = segment;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    // Keep raw segment if a custom metadata ID carries a literal `%`.
  }
  return unescapeRawPointerSegment(decoded);
}

function resolveLocalPointer(
  root: JsonSchemaNode,
  pointer: string,
): JsonSchemaNode | undefined {
  if (pointer === '#') return root;
  if (!pointer.startsWith('#/')) return undefined;
  let current: unknown = root;
  for (const rawSegment of pointer.slice(2).split('/')) {
    const decoded = decodePointerSegment(rawSegment);
    if (Array.isArray(current)) {
      if (!ARRAY_INDEX_PATTERN.test(decoded)) return undefined;
      const index = Number(decoded);
      if (index < 0 || index >= current.length) return undefined;
      current = current[index];
    } else if (isRecord(current)) {
      if (Object.hasOwn(current, decoded)) {
        current = current[decoded];
      } else {
        const literal = unescapeRawPointerSegment(rawSegment);
        if (literal !== decoded && Object.hasOwn(current, literal)) {
          current = current[literal];
        } else {
          return undefined;
        }
      }
    } else {
      return undefined;
    }
  }
  return isRecord(current) ? current : undefined;
}

function addVisiting(visiting: ReadonlySet<string>, ref: string): ReadonlySet<string> {
  const next = new Set(visiting);
  next.add(ref);
  return next;
}

function hasType(node: JsonSchemaNode, target: string): boolean {
  if (node.type === target) return true;
  return Array.isArray(node.type) && node.type.includes(target);
}

function jsonValueType(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function excludesType(
  root: JsonSchemaNode,
  node: unknown,
  target: string,
  visiting: ReadonlySet<string>,
): boolean {
  if (node === false) return true;
  if (!isRecord(node)) return false;
  if (node.not === true || (isRecord(node.not) && Object.keys(node.not).length === 0)) {
    return true;
  }
  if (typeof node.type === 'string' && node.type !== target) return true;
  if (Array.isArray(node.type) && !node.type.includes(target)) return true;
  if (Object.hasOwn(node, 'const') && jsonValueType(node.const) !== target) return true;
  if (
    Array.isArray(node.enum) &&
    node.enum.every((value) => jsonValueType(value) !== target)
  ) {
    return true;
  }

  if (typeof node.$ref === 'string' && !visiting.has(node.$ref)) {
    const resolved = resolveLocalPointer(root, node.$ref);
    if (
      resolved &&
      excludesType(root, resolved, target, addVisiting(visiting, node.$ref))
    ) {
      return true;
    }
  }
  if (
    Array.isArray(node.allOf) &&
    node.allOf.some((member) => excludesType(root, member, target, visiting))
  ) {
    return true;
  }
  if (
    Array.isArray(node.anyOf) &&
    node.anyOf.every((branch) => excludesType(root, branch, target, visiting))
  ) {
    return true;
  }
  if (
    Array.isArray(node.oneOf) &&
    node.oneOf.every((branch) => excludesType(root, branch, target, visiting))
  ) {
    return true;
  }
  return false;
}

function isArraySchema(
  root: JsonSchemaNode,
  node: unknown,
  visiting: ReadonlySet<string>,
): boolean {
  if (!isRecord(node)) return false;
  if (excludesType(root, node, 'array', visiting)) return false;
  if (hasType(node, 'array') || Array.isArray(node.prefixItems)) return true;

  if (typeof node.$ref === 'string' && !visiting.has(node.$ref)) {
    const resolved = resolveLocalPointer(root, node.$ref);
    if (resolved && isArraySchema(root, resolved, addVisiting(visiting, node.$ref))) {
      return true;
    }
  }
  if (
    Array.isArray(node.anyOf) &&
    node.anyOf.some((branch) => isArraySchema(root, branch, visiting))
  ) {
    return true;
  }
  if (
    Array.isArray(node.oneOf) &&
    node.oneOf.some((branch) => isArraySchema(root, branch, visiting))
  ) {
    return true;
  }
  if (
    Array.isArray(node.allOf) &&
    node.allOf.some((member) => isArraySchema(root, member, visiting))
  ) {
    return true;
  }
  return false;
}

function mergePropertyMaps(left: PropertyMap, right: PropertyMap): PropertyMap {
  const merged: PropertyMap = {};
  for (const key of Object.keys(left)) {
    setOwnMember(merged, key, left[key]);
  }
  for (const key of Object.keys(right)) {
    if (Object.hasOwn(merged, key)) {
      setOwnMember(merged, key, { allOf: [merged[key], right[key]] });
    } else {
      setOwnMember(merged, key, right[key]);
    }
  }
  return merged;
}

function isEmptyBranchList(branches: readonly PropertyMap[]): boolean {
  return (
    branches.length === 1 &&
    branches[0] !== undefined &&
    Object.keys(branches[0]).length === 0
  );
}

function cartesianMerge(
  left: readonly PropertyMap[],
  right: readonly PropertyMap[],
): PropertyMap[] {
  if (left.length === 0 || right.length === 0) return [];
  if (isEmptyBranchList(left)) return [...right];
  if (isEmptyBranchList(right)) return [...left];
  const limit = Math.max(MAX_COMBINED_BRANCHES, left.length, right.length);
  const out: PropertyMap[] = [];
  for (const l of left) {
    for (const r of right) {
      out.push(mergePropertyMaps(l, r));
      if (out.length >= limit) return out;
    }
  }
  return out;
}

function collectObjectBranches(
  root: JsonSchemaNode,
  node: unknown,
  visiting: ReadonlySet<string>,
): PropertyMap[] {
  if (!isRecord(node)) return [];
  if (excludesType(root, node, 'object', visiting)) return [];

  let branches: PropertyMap[] = [{}];

  if (isRecord(node.properties)) {
    const ownProps: PropertyMap = {};
    for (const key of Object.keys(node.properties)) {
      setOwnMember(ownProps, key, node.properties[key]);
    }
    branches = cartesianMerge(branches, [ownProps]);
  }

  if (typeof node.$ref === 'string') {
    if (visiting.has(node.$ref)) return [];
    const resolved = resolveLocalPointer(root, node.$ref);
    if (!resolved) return [];
    branches = cartesianMerge(
      branches,
      collectObjectBranches(root, resolved, addVisiting(visiting, node.$ref)),
    );
    if (branches.length === 0) return [];
  }

  if (Array.isArray(node.allOf)) {
    for (const member of node.allOf) {
      branches = cartesianMerge(branches, collectObjectBranches(root, member, visiting));
      if (branches.length === 0) return [];
    }
  }

  if (Array.isArray(node.anyOf)) {
    const unionBranches = node.anyOf.flatMap((branch) =>
      collectObjectBranches(root, branch, visiting),
    );
    branches = cartesianMerge(branches, unionBranches);
    if (branches.length === 0) return [];
  }

  if (Array.isArray(node.oneOf)) {
    const unionBranches = node.oneOf.flatMap((branch) =>
      collectObjectBranches(root, branch, visiting),
    );
    branches = cartesianMerge(branches, unionBranches);
    if (branches.length === 0) return [];
  }

  return branches;
}

/**
 * Inspect an operation output schema for list-envelope violations.
 *
 * Returns a deduplicated, code-unit-sorted list of violation strings prefixed
 * with `subject`.
 */
export function inspectEnvelope(
  schema: z.ZodType,
  subject: string,
  mustBeListEnvelope: boolean,
): string[] {
  const json = toJsonSchema(schema, 'output', 'any');
  const violations = new Set<string>();
  const hasBareArray = isArraySchema(json, json, EMPTY_VISITING);
  if (hasBareArray) {
    violations.add(
      `${subject}: root output must be an object envelope, not a bare array`,
    );
  }

  const objectBranches = collectObjectBranches(json, json, EMPTY_VISITING);
  const listBranches = objectBranches.filter(
    (props) =>
      Object.hasOwn(props, 'items') && isArraySchema(json, props.items, EMPTY_VISITING),
  );

  if (!hasBareArray && mustBeListEnvelope && listBranches.length === 0) {
    violations.add(
      `${subject}: list operation must return an object envelope with an array "items" property`,
    );
  }

  for (const props of listBranches) {
    const arrayProps = Object.keys(props)
      .filter((key) => isArraySchema(json, props[key], EMPTY_VISITING))
      .sort(compareCodeUnits);
    if (arrayProps.length > 1) {
      violations.add(
        `${subject}: a list carries one array, items, at its root; found: ${arrayProps.join(', ')}`,
      );
    }
    for (const cursorKey of FORBIDDEN_LIST_CURSOR_KEYS) {
      if (Object.hasOwn(props, cursorKey)) {
        violations.add(
          `${subject}: the cursor of a list is nextCursor, not ${cursorKey}`,
        );
      }
    }
  }

  return [...violations].sort(compareCodeUnits);
}
