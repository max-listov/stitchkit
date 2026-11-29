import { isRecord } from '../../internal/typed';
import {
  SCHEMA_KEYWORDS,
  SCHEMA_LIST_KEYWORDS,
  SCHEMA_MAP_KEYWORDS,
} from '../../json-schema/keywords';
import {
  encodePointerSegment,
  isObjectSchemaType,
  resolveJsonPointer,
  stripWithSchema,
  unwrapSingletonAllOf,
} from './provider-json-schema-strip';

const SINGLE_SUBSCHEMA_KEYWORDS: ReadonlySet<string> = new Set(SCHEMA_KEYWORDS);
const LIST_SUBSCHEMA_KEYWORDS: ReadonlySet<string> = new Set(SCHEMA_LIST_KEYWORDS);
const MAP_SUBSCHEMA_KEYWORDS: ReadonlySet<string> = new Set(SCHEMA_MAP_KEYWORDS);

const OPENAI_UNSUPPORTED_KEYWORDS = new Set(['propertyNames', '$schema', 'examples']);

const ANTHROPIC_STRIP_TO_DESCRIPTION = new Set([
  'minLength',
  'maxLength',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'minItems',
  'maxItems',
  'uniqueItems',
  'pattern',
  'propertyNames',
  'minProperties',
  'maxProperties',
]);

const REGEX_LOOKAROUND = /\(\?[=!<]/u;

function cloneJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cloneJsonValue);
  if (!isRecord(value)) return value;
  const copy: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) copy[key] = cloneJsonValue(entry);
  return copy;
}

/**
 * Transform one schema keyword's value using the canonical structural allowlist:
 * recurse only into subschema slots; preserve map keys and literal data keywords verbatim.
 */
function mapSubschemaEntry(
  key: string,
  entry: unknown,
  visit: (node: unknown) => unknown,
): unknown {
  if (SINGLE_SUBSCHEMA_KEYWORDS.has(key)) {
    if (Array.isArray(entry)) return entry.map(visit);
    return isRecord(entry) ? visit(entry) : cloneJsonValue(entry);
  }
  if (LIST_SUBSCHEMA_KEYWORDS.has(key) && Array.isArray(entry)) {
    return entry.map(visit);
  }
  if (MAP_SUBSCHEMA_KEYWORDS.has(key) && isRecord(entry)) {
    const mapped: Record<string, unknown> = {};
    for (const [entryKey, entrySchema] of Object.entries(entry)) {
      mapped[entryKey] = isRecord(entrySchema)
        ? visit(entrySchema)
        : cloneJsonValue(entrySchema);
    }
    return mapped;
  }
  if (key === 'dependencies' && isRecord(entry)) {
    const mapped: Record<string, unknown> = {};
    for (const [depKey, depValue] of Object.entries(entry)) {
      mapped[depKey] = isRecord(depValue) ? visit(depValue) : cloneJsonValue(depValue);
    }
    return mapped;
  }
  return cloneJsonValue(entry);
}

/** Visit every structural subschema child of `node`, skipping literal data keywords and map keys. */
function eachSubschemaChild(
  node: Record<string, unknown>,
  skipDefContainers: boolean,
  visit: (child: unknown) => void,
): void {
  for (const [key, entry] of Object.entries(node)) {
    if (skipDefContainers && (key === '$defs' || key === 'definitions')) continue;
    if (SINGLE_SUBSCHEMA_KEYWORDS.has(key)) {
      if (Array.isArray(entry)) {
        for (const item of entry) visit(item);
      } else {
        visit(entry);
      }
    } else if (LIST_SUBSCHEMA_KEYWORDS.has(key) && Array.isArray(entry)) {
      for (const item of entry) visit(item);
    } else if (MAP_SUBSCHEMA_KEYWORDS.has(key) && isRecord(entry)) {
      for (const child of Object.values(entry)) visit(child);
    } else if (key === 'dependencies' && isRecord(entry)) {
      for (const child of Object.values(entry)) {
        if (isRecord(child)) visit(child);
      }
    }
  }
}

function flattenStrictAnyOf(branches: readonly unknown[]): unknown[] {
  const flat: unknown[] = [];
  for (const branch of branches) {
    if (isRecord(branch) && Array.isArray(branch.anyOf) && Object.keys(branch).length === 1) {
      flat.push(...flattenStrictAnyOf(branch.anyOf));
    } else {
      flat.push(branch);
    }
  }
  return flat;
}

function makeStrictNullable(propSchema: Record<string, unknown>): Record<string, unknown> {
  if (propSchema.const !== undefined) {
    return propSchema.const === null ? propSchema : { anyOf: [propSchema, { type: 'null' }] };
  }
  if (Array.isArray(propSchema.enum)) {
    const nextEnum = propSchema.enum.includes(null)
      ? propSchema.enum
      : [...propSchema.enum, null];
    if (typeof propSchema.type === 'string') {
      return propSchema.type === 'null'
        ? { ...propSchema, enum: nextEnum }
        : { ...propSchema, type: [propSchema.type, 'null'], enum: nextEnum };
    }
    if (Array.isArray(propSchema.type)) {
      const nextType = propSchema.type.includes('null')
        ? propSchema.type
        : [...propSchema.type, 'null'];
      return { ...propSchema, type: nextType, enum: nextEnum };
    }
    return { ...propSchema, enum: nextEnum };
  }
  if (typeof propSchema.type === 'string') {
    return propSchema.type === 'null'
      ? propSchema
      : { ...propSchema, type: [propSchema.type, 'null'] };
  }
  if (Array.isArray(propSchema.type)) {
    return propSchema.type.includes('null')
      ? propSchema
      : { ...propSchema, type: [...propSchema.type, 'null'] };
  }
  if (Array.isArray(propSchema.anyOf)) {
    const flat = flattenStrictAnyOf(propSchema.anyOf);
    const alreadyNullable = flat.some((branch) => isRecord(branch) && branch.type === 'null');
    return alreadyNullable
      ? { ...propSchema, anyOf: flat }
      : { ...propSchema, anyOf: [...flat, { type: 'null' }] };
  }
  return { anyOf: [propSchema, { type: 'null' }] };
}

function closeStrictObjectJsonSchema(out: Record<string, unknown>): void {
  if (isRecord(out.additionalProperties)) {
    throw new TypeError(
      'OpenAI strict JSON Schema does not support dynamic record schemas (object additionalProperties); declare explicit object properties or disable strict mode',
    );
  }
  if (isRecord(out.properties)) {
    const existingRequired = new Set(
      Array.isArray(out.required)
        ? out.required.filter((item): item is string => typeof item === 'string')
        : [],
    );
    const nextProperties: Record<string, unknown> = {};
    const allKeys = Object.keys(out.properties);
    for (const propKey of allKeys) {
      const propSchema = out.properties[propKey];
      nextProperties[propKey] =
        !existingRequired.has(propKey) && isRecord(propSchema)
          ? makeStrictNullable(propSchema)
          : propSchema;
    }
    out.properties = nextProperties;
    out.required = allKeys;
    out.additionalProperties = false;
  } else {
    out.properties = {};
    out.required = [];
    out.additionalProperties = false;
  }
}

/**
 * Normalize a JSON Schema for OpenAI Responses `text.format` (`json_schema`) and strict tools:
 * - Unwraps Zod 4 singleton `allOf` around `$ref`,
 * - Strips unsupported keywords (`propertyNames`, `$schema`, `examples`, lookaround `pattern`)
 *   strictly on schema nodes while preserving map keys (e.g. `properties`, `$defs`) and literal
 *   data values (`default`, `const`, `enum`, `example`, …) verbatim,
 * - When `strict` is true, rewrites `oneOf` to `anyOf`, refuses dynamic record schemas
 *   (`additionalProperties` objects), enforces `additionalProperties: false` and marks every
 *   declared property `required` (making optional properties nullable so the contract stays
 *   faithful), and closes empty `{ type: 'object' }` schemas without `properties`.
 */
export function normalizeOpenAiJsonSchema(
  schema: Record<string, unknown>,
  strict: boolean,
): Record<string, unknown> {
  const visitSchema = (value: unknown): unknown => {
    if (!isRecord(value)) return cloneJsonValue(value);
    const unwrapped = unwrapSingletonAllOf(value);
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(unwrapped)) {
      if (OPENAI_UNSUPPORTED_KEYWORDS.has(key)) continue;
      if (key === 'pattern' && typeof entry === 'string' && REGEX_LOOKAROUND.test(entry)) {
        continue;
      }
      if (strict && (key === 'oneOf' || key === 'anyOf') && Array.isArray(entry)) {
        const mapped = flattenStrictAnyOf(entry.map(visitSchema));
        out.anyOf = Array.isArray(out.anyOf) ? [...out.anyOf, ...mapped] : mapped;
        continue;
      }
      out[key] = mapSubschemaEntry(key, entry, visitSchema);
    }
    if (strict && isObjectSchemaType(out.type)) {
      closeStrictObjectJsonSchema(out);
    }
    return out;
  };
  const normalized = visitSchema(schema);
  return isRecord(normalized) ? normalized : {};
}

/**
 * Strip `null` values synthesized by OpenAI/OpenRouter strict JSON Schema optional-to-nullable
 * rewriting, omitting a `null` property ONLY where the original pre-strict JSON Schema declared
 * the property optional (not in `required`) and did NOT explicitly permit `null`.
 */
export function stripStrictOptionalNulls(
  parsed: unknown,
  originalInputSchema: unknown,
): unknown {
  if (!isRecord(originalInputSchema)) return parsed;
  return stripWithSchema(parsed, originalInputSchema, originalInputSchema);
}

function assertNoRecursiveRefs(root: Record<string, unknown>): void {
  const visiting = new Set<string>(['#']);
  const visited = new Set<string>();

  const walk = (node: unknown, skipDefContainers: boolean): void => {
    if (!isRecord(node)) return;
    if (typeof node.$ref === 'string') {
      const ref = node.$ref;
      if (visiting.has(ref)) {
        throw new TypeError(
          `Anthropic structured output schema contains recursive $ref "${ref}"`,
        );
      }
      if (!visited.has(ref)) {
        const target = resolveJsonPointer(root, ref);
        if (target !== undefined) {
          visiting.add(ref);
          walk(target, false);
          visiting.delete(ref);
        }
        visited.add(ref);
      }
    }
    eachSubschemaChild(node, skipDefContainers, (child) => walk(child, false));
  };

  walk(root, true);
  visiting.delete('#');
  visited.add('#');

  for (const containerKey of ['$defs', 'definitions'] as const) {
    const container = root[containerKey];
    if (!isRecord(container)) continue;
    for (const [defName, defSchema] of Object.entries(container)) {
      const ref = `#/${containerKey}/${encodePointerSegment(defName)}`;
      if (visited.has(ref)) continue;
      visiting.add(ref);
      walk(defSchema, false);
      visiting.delete(ref);
      visited.add(ref);
    }
  }
}

/**
 * Prepare a JSON Schema for Anthropic's native `output_config.format` (`json_schema`) and
 * strict tools:
 * - Moves unsupported constraint keywords (`minLength`, `pattern`, `minimum`, …) on schema
 *   nodes into `description` notes so semantic intent survives without HTTP 400 rejections,
 *   while preserving map keys (e.g. `properties`, `$defs`) and literal data values verbatim,
 * - Refuses dynamic record schemas (`additionalProperties` objects) fail-fast (I9) and sets
 *   `additionalProperties: false` on every object node (required by Anthropic grammar compiler),
 * - Rejects recursive `$ref` cycles via structural DFS over `$defs`/`definitions` without
 *   false-positiving on shared non-cyclic `$ref` branches or literal `$ref` data values.
 */
export function prepareAnthropicJsonSchema(
  schema: Record<string, unknown>,
): Record<string, unknown> {
  assertNoRecursiveRefs(schema);

  const visitSchema = (value: unknown): unknown => {
    if (!isRecord(value)) return cloneJsonValue(value);
    const unwrapped = unwrapSingletonAllOf(value);
    const out: Record<string, unknown> = {};
    const constraintNotes: string[] = [];
    for (const [key, entry] of Object.entries(unwrapped)) {
      if (key === '$schema') continue;
      if (ANTHROPIC_STRIP_TO_DESCRIPTION.has(key)) {
        constraintNotes.push(`${key}=${JSON.stringify(entry)}`);
        continue;
      }
      if ((key === 'oneOf' || key === 'anyOf') && Array.isArray(entry)) {
        const mapped = flattenStrictAnyOf(entry.map(visitSchema));
        out.anyOf = Array.isArray(out.anyOf) ? [...out.anyOf, ...mapped] : mapped;
        continue;
      }
      out[key] = mapSubschemaEntry(key, entry, visitSchema);
    }
    if (constraintNotes.length > 0) {
      const existing = typeof out.description === 'string' ? out.description : '';
      const suffix = `Constraints: ${constraintNotes.join(', ')}`;
      out.description = existing.length > 0 ? `${existing} (${suffix})` : suffix;
    }
    if (isObjectSchemaType(out.type)) {
      if (isRecord(out.additionalProperties)) {
        throw new TypeError(
          'Anthropic structured output JSON Schema does not support dynamic record schemas (object additionalProperties); declare explicit object properties instead',
        );
      }
      out.additionalProperties = false;
    }
    return out;
  };
  const prepared = visitSchema(schema);
  return isRecord(prepared) ? prepared : {};
}
