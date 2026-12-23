import { z } from 'zod';
import {
  assertInputNestingDepth,
  assertInputRecursionDepth,
} from '../../contract/define-validation';
import { setOwnMember } from '../../internal/own-member';
import { isRecord } from '../../internal/typed';
import { withDraft2020Keywords } from '../../json-schema/dialect';
import { toJsonSchemaReadonly } from '../../json-schema/json-schema';
import {
  flattenToolJsonSchema,
  freezeToolJsonSchema,
  type ToolPresentationSchema,
} from './flatten';
import { inlineSchemaReferences } from './inline-references';
import { limitInputNesting } from './nesting-limit';
import {
  getCachedPreDefaultsPresentation,
  getCachedPresentation,
  getOrBuildExtendPresentation,
  setCachedPreDefaultsPresentation,
  setCachedPresentation,
} from './presentation-cache';

export interface ToolPresentationConfig {
  paramsSchema?: z.ZodType;
  inputSchema?: z.ZodType;
  extendSchema?: Record<string, z.ZodType>;
  flattenUnionInput?: boolean;
  /**
   * Write every `$ref` out in place and unroll each recursive definition this
   * many levels, so the document carries no reference at all. Absent: the
   * document keeps its `definitions` and references.
   */
  inputRecursionDepth?: number;
  /**
   * The most levels the provider accepts in one input document; a node whose next step crosses it
   * becomes an open node. Absent: no limit. → `limitInputNesting`.
   */
  inputNestingDepth?: number;
  /** Receives each property path the nesting limit opened, for the typed-property check. */
  onInputNestingOpened?: (path: string) => void;
  unrepresentable?: 'throw' | 'any';
  /** A tool view's input defaults — what the model is told it gets by omitting a key. */
  defaults?: Readonly<Record<string, unknown>>;
}

function withoutDialect(schema: ToolPresentationSchema): ToolPresentationSchema {
  const result: ToolPresentationSchema = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key !== '$schema') result[key] = value;
  }
  return result;
}

function hasLocalReference(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasLocalReference);
  if (!isRecord(value)) return false;
  if (typeof value.$ref === 'string' && value.$ref.startsWith('#')) return true;
  return Object.values(value).some(hasLocalReference);
}

/**
 * Definition names carry their namespace as a prefix rather than living inside a
 * per-namespace wrapper. A nested `definitions` block is a valid JSON Pointer
 * target and an unreadable one: a reader that looks for definitions where the
 * dialect puts them — at the document root — never finds `#/definitions/input/
 * definitions/x`, and our own MCP client was one such reader.
 */
const NAMESPACE_SEPARATOR = '__';

const DEFINITION_KEYWORDS = ['definitions', '$defs'];

interface RewriteTargets {
  /** Set when a reference points at the document root rather than a definition. */
  rootReferenced: boolean;
}

function rewriteReference(
  reference: string,
  namespace: string,
  targets: RewriteTargets,
): string {
  if (reference === '#' || reference === '#/') {
    targets.rootReferenced = true;
    return `#/definitions/${namespace}`;
  }
  const segments = reference.slice(2).split('/');
  const [keyword, name, ...rest] = segments;
  if (
    keyword !== undefined &&
    name !== undefined &&
    DEFINITION_KEYWORDS.includes(keyword)
  ) {
    const renamed = `${namespace}${NAMESPACE_SEPARATOR}${name}`;
    return ['#', 'definitions', renamed, ...rest].join('/');
  }
  targets.rootReferenced = true;
  return `#/definitions/${namespace}/${segments.join('/')}`;
}

function rewriteLocalReferences(
  value: unknown,
  namespace: string,
  targets: RewriteTargets,
): unknown {
  if (Array.isArray(value)) {
    return value.map((child) => rewriteLocalReferences(child, namespace, targets));
  }
  if (!isRecord(value)) return value;
  const rewritten: ToolPresentationSchema = {};
  for (const [key, child] of Object.entries(value)) {
    setOwnMember(
      rewritten,
      key,
      key === '$ref' && typeof child === 'string' && child.startsWith('#')
        ? rewriteReference(child, namespace, targets)
        : rewriteLocalReferences(child, namespace, targets),
    );
  }
  return rewritten;
}

/**
 * Keep component-local `#` references local after params/input are merged, with
 * every definition hoisted to the document root under a namespaced name.
 */
function namespaceLocalReferences(
  schema: ToolPresentationSchema | undefined,
  namespace: string,
): ToolPresentationSchema | undefined {
  if (!schema || !hasLocalReference(schema)) return schema;
  const targets: RewriteTargets = { rootReferenced: false };
  const rewritten = rewriteLocalReferences(schema, namespace, targets);
  if (!isRecord(rewritten)) return schema;

  const definitions: Record<string, unknown> = {};
  const body: ToolPresentationSchema = {};
  for (const [key, value] of Object.entries(rewritten)) {
    if (DEFINITION_KEYWORDS.includes(key)) {
      if (isRecord(value)) {
        for (const [name, definition] of Object.entries(value)) {
          definitions[`${namespace}${NAMESPACE_SEPARATOR}${name}`] = definition;
        }
      }
      continue;
    }
    body[key] = value;
  }
  if (targets.rootReferenced) definitions[namespace] = withoutDialect(body);
  if (Object.keys(definitions).length === 0) return body;
  return { ...body, definitions };
}

function objectProperties(schema: ToolPresentationSchema): ToolPresentationSchema | null {
  return schema.type === 'object' && isRecord(schema.properties)
    ? schema.properties
    : null;
}

function requiredKeys(schema: ToolPresentationSchema): string[] {
  return Array.isArray(schema.required)
    ? schema.required.filter((key): key is string => typeof key === 'string')
    : [];
}

/**
 * Definitions belong to the document, not to a branch of it: a `#/definitions/x`
 * reference is resolved from the root, so an `allOf` merge has to lift both
 * branches' definitions up with it.
 */
function hoistDefinitions(schema: ToolPresentationSchema): ToolPresentationSchema {
  const branches = Array.isArray(schema.allOf) ? schema.allOf : [];
  const definitions: Record<string, unknown> = {};
  const lifted = branches.map((branch) => {
    if (!isRecord(branch) || !isRecord(branch.definitions)) return branch;
    Object.assign(definitions, branch.definitions);
    const rest: ToolPresentationSchema = {};
    for (const [key, value] of Object.entries(branch)) {
      if (key !== 'definitions') rest[key] = value;
    }
    return rest;
  });
  if (Object.keys(definitions).length === 0) return schema;
  return { ...schema, allOf: lifted, definitions };
}

/** Raised when params, input, or extend schemas declare conflicting property names. */
export class SchemaMergeConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SchemaMergeConflictError';
  }
}

function mergeObjectSchemas(
  left: ToolPresentationSchema,
  right: ToolPresentationSchema,
  rightOwnsUnknownKeys: boolean,
): ToolPresentationSchema {
  const leftProperties = objectProperties(left);
  const rightProperties = objectProperties(right);
  if (!leftProperties || !rightProperties)
    return hoistDefinitions({ allOf: [left, right] });

  const conflicts = Object.keys(leftProperties).filter((key) => key in rightProperties);
  if (conflicts.length > 0) {
    throw new SchemaMergeConflictError(
      `Schema merge conflict: ${conflicts.join(', ')} appear in both params and input`,
    );
  }

  const merged: ToolPresentationSchema = {
    type: 'object',
    properties: { ...leftProperties, ...rightProperties },
    required: [...new Set([...requiredKeys(left), ...requiredKeys(right)])],
  };
  const leftDefinitions = isRecord(left.definitions) ? left.definitions : {};
  const rightDefinitions = isRecord(right.definitions) ? right.definitions : {};
  const definitions = { ...leftDefinitions, ...rightDefinitions };
  if (Object.keys(definitions).length > 0) merged.definitions = definitions;
  const unknownKeys = rightOwnsUnknownKeys
    ? right.additionalProperties
    : left.additionalProperties;
  if (unknownKeys !== undefined) merged.additionalProperties = unknownKeys;
  return merged;
}

interface ProjectionSteps {
  unrepresentable: 'throw' | 'any';
  flatten: boolean;
  recursionDepth: number | undefined;
}

function schemaFromZod(
  schema: z.ZodType | undefined,
  steps: ProjectionSteps,
): ToolPresentationSchema | undefined {
  if (!schema) return undefined;
  const json = toJsonSchemaReadonly(schema, 'input', steps.unrepresentable, 'draft-07');
  // References are written out before the flattening: a discriminated union
  // reached through a reference is only visible to it once it stands in place.
  const inlined =
    steps.recursionDepth === undefined
      ? json
      : inlineSchemaReferences(json, steps.recursionDepth);
  return steps.flatten ? flattenToolJsonSchema(inlined) : inlined;
}

function buildPreDefaultsPresentation(
  config: ToolPresentationConfig,
  steps: ProjectionSteps,
): ToolPresentationSchema {
  const preKey = {
    inputSchema: config.inputSchema,
    paramsSchema: config.paramsSchema,
    extendSchema: config.extendSchema,
    unrepresentable: steps.unrepresentable,
    flatten: steps.flatten,
    recursionDepth: steps.recursionDepth,
  };
  const cachedBase = getCachedPreDefaultsPresentation(preKey);
  if (cachedBase !== undefined) return cachedBase;

  const params = namespaceLocalReferences(
    schemaFromZod(config.paramsSchema, steps),
    'params',
  );
  const input = namespaceLocalReferences(
    schemaFromZod(config.inputSchema, steps),
    'input',
  );

  let presentation: ToolPresentationSchema;
  if (params && input) {
    presentation = mergeObjectSchemas(
      withoutDialect(params),
      withoutDialect(input),
      true,
    );
  } else if (input) {
    presentation = input;
  } else if (params) {
    presentation = params;
  } else {
    presentation = {
      $schema: 'http://json-schema.org/draft-07/schema#',
      type: 'object',
      properties: {},
    };
  }

  if (config.extendSchema) {
    const extendSchema = config.extendSchema;
    const extra = getOrBuildExtendPresentation(
      extendSchema,
      steps.unrepresentable,
      steps.flatten,
      steps.recursionDepth,
      () =>
        namespaceLocalReferences(schemaFromZod(z.object(extendSchema), steps), 'extend'),
    );
    if (extra) {
      presentation = mergeObjectSchemas(
        withoutDialect(extra),
        withoutDialect(presentation),
        true,
      );
    }
  }

  const frozenBase = freezeToolJsonSchema(presentation);
  setCachedPreDefaultsPresentation(preKey, frozenBase);
  return frozenBase;
}

/** Build the one model-facing document shared by MCP, agents and manifests. */
export function buildToolPresentationSchema(
  config: ToolPresentationConfig,
): ToolPresentationSchema {
  assertInputRecursionDepth('inputRecursionDepth', config.inputRecursionDepth);
  assertInputNestingDepth('inputNestingDepth', config.inputNestingDepth);
  const steps: ProjectionSteps = {
    unrepresentable: config.unrepresentable ?? 'any',
    flatten: config.flattenUnionInput ?? false,
    recursionDepth: config.inputRecursionDepth,
  };

  if (config.defaults === undefined) {
    const fullKey = {
      inputSchema: config.inputSchema,
      paramsSchema: config.paramsSchema,
      extendSchema: config.extendSchema,
      unrepresentable: steps.unrepresentable,
      flatten: steps.flatten,
      recursionDepth: steps.recursionDepth,
      nestingDepth: config.inputNestingDepth,
    };
    const cached = getCachedPresentation(fullKey);
    if (cached !== undefined) {
      if (config.onInputNestingOpened) {
        for (const path of cached.openedPaths) config.onInputNestingOpened(path);
      }
      return cached.schema;
    }

    let presentation = buildPreDefaultsPresentation(config, steps);
    const openedPaths: string[] = [];
    // Last: the limit applies to the document as the provider receives it.
    if (config.inputNestingDepth !== undefined) {
      presentation = limitInputNesting(presentation, config.inputNestingDepth, (path) =>
        openedPaths.push(path),
      );
    }
    if (presentation.$schema === undefined) {
      presentation = {
        $schema: 'http://json-schema.org/draft-07/schema#',
        ...presentation,
      };
    }
    const frozen = freezeToolJsonSchema(presentation);
    const frozenPaths = Object.freeze(openedPaths);
    setCachedPresentation(fullKey, { schema: frozen, openedPaths: frozenPaths });
    if (config.onInputNestingOpened) {
      for (const path of frozenPaths) config.onInputNestingOpened(path);
    }
    return frozen;
  }

  let presentation = withToolDefaults(
    buildPreDefaultsPresentation(config, steps),
    config.defaults,
  );
  // Last: the limit applies to the document as the provider receives it.
  if (config.inputNestingDepth !== undefined) {
    presentation = limitInputNesting(
      presentation,
      config.inputNestingDepth,
      config.onInputNestingOpened,
    );
  }

  if (presentation.$schema === undefined) {
    presentation = {
      $schema: 'http://json-schema.org/draft-07/schema#',
      ...presentation,
    };
  }
  return freezeToolJsonSchema(presentation);
}

/**
 * State a tool view's defaults in the document the model reads: the property
 * carries the tool's `default`, and a key the tool fills itself is no longer
 * required of the model. Without this the schema would advertise the HTTP
 * default and the model would pay for a key it never has to send. → ADR 0196.
 */
function withToolDefaults(
  schema: ToolPresentationSchema,
  defaults: Readonly<Record<string, unknown>>,
): ToolPresentationSchema {
  const properties = objectProperties(schema);
  if (!properties) return schema;
  const keys = Object.keys(defaults).filter((key) => isRecord(properties[key]));
  if (keys.length === 0) return schema;
  const nextProperties: ToolPresentationSchema = { ...properties };
  for (const key of keys) {
    const property = properties[key];
    // A copy: the document is deep-frozen below, and freezing the declared
    // value itself would freeze the application's own object with it.
    if (!isRecord(property)) continue;
    const value = structuredClone(defaults[key]);
    // Draft-07 ignores every keyword beside a `$ref`, so a default written next
    // to one would be invisible to the model; the reference moves into `allOf`.
    nextProperties[key] =
      typeof property.$ref === 'string'
        ? { allOf: [property], default: value }
        : { ...property, default: value };
  }
  const required = requiredKeys(schema).filter((key) => !keys.includes(key));
  const next: ToolPresentationSchema = { ...schema, properties: nextProperties };
  if (Array.isArray(schema.required)) next.required = required;
  return next;
}

export function isObjectPresentationSchema(schema: ToolPresentationSchema): boolean {
  return schema.type === 'object' && isRecord(schema.properties);
}

/**
 * Metadata passed to the Zod identity carrier.
 *
 * The SDK supplies its own dialect and it is 2020-12, so the document has to
 * speak 2020-12: draft-07 `definitions` under a 2020-12 `$schema` leave every
 * `#/definitions/...` pointer unresolvable, and a tuple's draft-07 `items` list
 * is not a schema there, so a client that validates tool schemas drops the tool.
 * → ADR 0185, ADR 0268.
 */
export function presentationMetadata(
  schema: ToolPresentationSchema,
): ToolPresentationSchema {
  return withDraft2020Keywords(withoutDialect(schema));
}
