import { z } from 'zod';

/** Allowed primitive or string-array values in an ACP v1 `elicitation/create` accept `content`. */
export const AcpElicitationContentValueSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.array(z.string()),
]);
/** One field value in an accepted ACP v1 elicitation response. */
export type AcpElicitationContentValue = z.infer<typeof AcpElicitationContentValueSchema>;

/** Strict Zod schema for one selectable option on a projected ACP v1 elicitation form field. */
export const AcpElicitationFieldOptionSchema = z.strictObject({
  value: z.string(),
  label: z.string(),
  description: z.string().optional(),
});
/** One selectable choice on a projected ACP v1 elicitation form field. */
export type AcpElicitationFieldOption = z.infer<typeof AcpElicitationFieldOptionSchema>;

/** Strict Zod schema for one projected field of an ACP v1 form-mode `requestedSchema`. */
export const AcpElicitationFormFieldSchema = z.strictObject({
  id: z.string(),
  kind: z.enum(['text', 'number', 'integer', 'boolean', 'choice', 'multi-choice']),
  title: z.string().optional(),
  description: z.string().optional(),
  required: z.boolean(),
  options: z.array(AcpElicitationFieldOptionSchema).optional(),
  minItems: z.int().nonnegative().optional(),
  maxItems: z.int().nonnegative().optional(),
  default: AcpElicitationContentValueSchema.optional(),
  otherFieldId: z.string().min(1).optional(),
});
/** Projected field descriptor inferred from `AcpElicitationFormFieldSchema`. */
export type AcpElicitationFormField = z.infer<typeof AcpElicitationFormFieldSchema>;

type JsonRecord = Record<string, unknown>;

const NonNegativeIntSchema = z.int().nonnegative();
const ALLOWED_STRING_FORMATS = new Set(['email', 'uri', 'date', 'date-time']);
const UNSUPPORTED_KEYS = ['allOf', 'not', '$ref', 'if', 'then', 'else'];
const VALUE_KEYS = ['enum', 'oneOf', 'anyOf', 'const'];
const ROOT_EXTRA_KEYS = [
  ...VALUE_KEYS,
  'patternProperties',
  'dependentRequired',
  'dependentSchemas',
];
const NUMBERED_KEY_RE = /^(.*?)(\d+)$/;

function isPlainRecord(value: unknown): value is JsonRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function ownDefined(record: JsonRecord, key: string): unknown {
  if (!Object.hasOwn(record, key)) return undefined;
  const value = record[key];
  return value === null ? undefined : value;
}

function hasAnyDefinedKey(record: JsonRecord, keys: readonly string[]): boolean {
  return keys.some((key) => ownDefined(record, key) !== undefined);
}

function optionalStringField(record: JsonRecord, key: string): string | undefined | null {
  const value = ownDefined(record, key);
  return value === undefined ? undefined : typeof value === 'string' ? value : null;
}

function optionalNonNegIntField(
  record: JsonRecord,
  key: string,
): number | undefined | null {
  const value = ownDefined(record, key);
  if (value === undefined) return undefined;
  const parsed = NonNegativeIntSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function optionalNumericField(
  record: JsonRecord,
  key: string,
  integerOnly: boolean,
): number | undefined | null {
  const value = ownDefined(record, key);
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return integerOnly && !Number.isSafeInteger(value) ? null : value;
}

function parseUntitledOptions(raw: unknown): AcpElicitationFieldOption[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const seen = new Set<string>();
  const options: AcpElicitationFieldOption[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string' || seen.has(entry)) return undefined;
    seen.add(entry);
    options.push({ value: entry, label: entry });
  }
  return options;
}

function parseTitledOptions(raw: unknown): AcpElicitationFieldOption[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const seen = new Set<string>();
  const options: AcpElicitationFieldOption[] = [];
  for (const entry of raw) {
    if (
      !isPlainRecord(entry) ||
      hasAnyDefinedKey(entry, UNSUPPORTED_KEYS) ||
      hasAnyDefinedKey(entry, ['enum', 'oneOf', 'anyOf'])
    ) {
      return undefined;
    }
    if (entry.type !== undefined && entry.type !== null && entry.type !== 'string') {
      return undefined;
    }
    const constVal = entry.const;
    const title = entry.title;
    if (typeof constVal !== 'string' || typeof title !== 'string' || seen.has(constVal)) {
      return undefined;
    }
    const description = optionalStringField(entry, 'description');
    if (description === null) return undefined;
    seen.add(constVal);
    options.push({
      value: constVal,
      label: title,
      ...(description !== undefined && { description }),
    });
  }
  return options;
}

interface ParsedFormProperty {
  readonly field: AcpElicitationFormField;
  readonly isSimpleOptionalText: boolean;
}

function parseStringProperty(
  id: string,
  prop: JsonRecord,
  required: boolean,
  base: { readonly title?: string; readonly description?: string },
): ParsedFormProperty | undefined {
  if (hasAnyDefinedKey(prop, ['anyOf', 'const'])) return undefined;
  const rawEnum = ownDefined(prop, 'enum');
  const rawOneOf = ownDefined(prop, 'oneOf');
  if (rawEnum !== undefined && rawOneOf !== undefined) return undefined;
  const format = optionalStringField(prop, 'format');
  if (format === null || (format !== undefined && !ALLOWED_STRING_FORMATS.has(format))) {
    return undefined;
  }
  const minLength = optionalNonNegIntField(prop, 'minLength');
  const maxLength = optionalNonNegIntField(prop, 'maxLength');
  if (minLength === null || maxLength === null) return undefined;
  if (minLength !== undefined && maxLength !== undefined && minLength > maxLength) {
    return undefined;
  }
  const pattern = optionalStringField(prop, 'pattern');
  const defaultValue = optionalStringField(prop, 'default');
  if (pattern === null || defaultValue === null) return undefined;
  if (defaultValue !== undefined) {
    const length = Array.from(defaultValue).length;
    if (minLength !== undefined && length < minLength) return undefined;
    if (maxLength !== undefined && length > maxLength) return undefined;
  }

  if (rawOneOf !== undefined || rawEnum !== undefined) {
    const options =
      rawOneOf !== undefined
        ? parseTitledOptions(rawOneOf)
        : parseUntitledOptions(rawEnum);
    if (options === undefined) return undefined;
    if (
      defaultValue !== undefined &&
      !options.some((opt) => opt.value === defaultValue)
    ) {
      return undefined;
    }
    return {
      field: {
        id,
        kind: 'choice',
        ...base,
        required,
        options,
        ...(defaultValue !== undefined && { default: defaultValue }),
      },
      isSimpleOptionalText: false,
    };
  }
  return {
    field: {
      id,
      kind: 'text',
      ...base,
      required,
      ...(defaultValue !== undefined && { default: defaultValue }),
    },
    isSimpleOptionalText:
      !required &&
      format === undefined &&
      pattern === undefined &&
      minLength === undefined &&
      maxLength === undefined &&
      defaultValue === undefined,
  };
}

function parseArrayProperty(
  id: string,
  prop: JsonRecord,
  required: boolean,
  base: { readonly title?: string; readonly description?: string },
): ParsedFormProperty | undefined {
  if (hasAnyDefinedKey(prop, VALUE_KEYS)) return undefined;
  const items = Object.hasOwn(prop, 'items') ? prop.items : undefined;
  if (
    !isPlainRecord(items) ||
    hasAnyDefinedKey(items, UNSUPPORTED_KEYS) ||
    hasAnyDefinedKey(items, ['oneOf', 'const'])
  ) {
    return undefined;
  }
  const rawEnum = ownDefined(items, 'enum');
  const rawAnyOf = ownDefined(items, 'anyOf');
  const itemsType = ownDefined(items, 'type');
  if (rawEnum !== undefined && rawAnyOf !== undefined) return undefined;
  const options =
    itemsType === 'string' && rawEnum !== undefined
      ? parseUntitledOptions(rawEnum)
      : (itemsType === undefined || itemsType === 'string') && rawAnyOf !== undefined
        ? parseTitledOptions(rawAnyOf)
        : undefined;
  if (options === undefined) return undefined;
  const minItems = optionalNonNegIntField(prop, 'minItems');
  const maxItems = optionalNonNegIntField(prop, 'maxItems');
  if (minItems === null || maxItems === null) return undefined;
  if (minItems !== undefined && maxItems !== undefined && minItems > maxItems)
    return undefined;
  if (minItems !== undefined && minItems > options.length) return undefined;
  let defaultValue: string[] | undefined;
  const rawDefault = ownDefined(prop, 'default');
  if (rawDefault !== undefined) {
    if (!Array.isArray(rawDefault) || !rawDefault.every((v) => typeof v === 'string')) {
      return undefined;
    }
    const allowed = new Set(options.map((opt) => opt.value));
    if (
      !rawDefault.every((v) => allowed.has(v)) ||
      (minItems !== undefined && rawDefault.length < minItems) ||
      (maxItems !== undefined && rawDefault.length > maxItems) ||
      (prop.uniqueItems === true && new Set(rawDefault).size !== rawDefault.length)
    ) {
      return undefined;
    }
    defaultValue = [...rawDefault];
  }
  return {
    field: {
      id,
      kind: 'multi-choice',
      ...base,
      required,
      options,
      ...(minItems !== undefined && { minItems }),
      ...(maxItems !== undefined && { maxItems }),
      ...(defaultValue !== undefined && { default: defaultValue }),
    },
    isSimpleOptionalText: false,
  };
}

function parseProperty(
  id: string,
  prop: unknown,
  required: boolean,
): ParsedFormProperty | undefined {
  if (!isPlainRecord(prop) || hasAnyDefinedKey(prop, UNSUPPORTED_KEYS)) return undefined;
  const title = optionalStringField(prop, 'title');
  const description = optionalStringField(prop, 'description');
  if (title === null || description === null) return undefined;
  const base = {
    ...(title !== undefined && { title }),
    ...(description !== undefined && { description }),
  };
  switch (prop.type) {
    case 'string':
      return parseStringProperty(id, prop, required, base);
    case 'number':
    case 'integer': {
      if (hasAnyDefinedKey(prop, VALUE_KEYS)) return undefined;
      const integerOnly = prop.type === 'integer';
      const minimum = optionalNumericField(prop, 'minimum', integerOnly);
      const maximum = optionalNumericField(prop, 'maximum', integerOnly);
      const defaultValue = optionalNumericField(prop, 'default', integerOnly);
      if (minimum === null || maximum === null || defaultValue === null) return undefined;
      if (minimum !== undefined && maximum !== undefined && minimum > maximum)
        return undefined;
      if (
        defaultValue !== undefined &&
        ((minimum !== undefined && defaultValue < minimum) ||
          (maximum !== undefined && defaultValue > maximum))
      ) {
        return undefined;
      }
      return {
        field: {
          id,
          kind: prop.type,
          ...base,
          required,
          ...(defaultValue !== undefined && { default: defaultValue }),
        },
        isSimpleOptionalText: false,
      };
    }
    case 'boolean': {
      if (hasAnyDefinedKey(prop, VALUE_KEYS)) return undefined;
      const rawDefault = ownDefined(prop, 'default');
      if (rawDefault !== undefined && typeof rawDefault !== 'boolean') return undefined;
      return {
        field: {
          id,
          kind: 'boolean',
          ...base,
          required,
          ...(rawDefault !== undefined && { default: rawDefault }),
        },
        isSimpleOptionalText: false,
      };
    }
    case 'array':
      return parseArrayProperty(id, prop, required, base);
    default:
      return undefined;
  }
}

function otherParentOf(id: string, visibleIds: ReadonlySet<string>): string | undefined {
  for (const suffix of ['__other', '_other']) {
    if (!id.endsWith(suffix)) continue;
    const base = id.slice(0, -suffix.length);
    if (base.length > 0 && visibleIds.has(base)) return base;
  }
  return undefined;
}

function sortFormFieldsNumerically(
  fields: readonly AcpElicitationFormField[],
): AcpElicitationFormField[] {
  const visibleIds = new Set(fields.map((field) => field.id));
  const trailersByParent = new Map<string, AcpElicitationFormField[]>();
  const attached = new Set<string>();
  for (const field of fields) {
    const parentId = otherParentOf(field.id, visibleIds);
    if (parentId === undefined) continue;
    const list = trailersByParent.get(parentId) ?? [];
    list.push(field);
    trailersByParent.set(parentId, list);
    attached.add(field.id);
  }
  const collectUnit = (field: AcpElicitationFormField): AcpElicitationFormField[] => [
    field,
    ...(trailersByParent.get(field.id) ?? []).flatMap(collectUnit),
  ];
  const units = fields
    .filter((field) => !attached.has(field.id))
    .map((field) => ({ id: field.id, items: collectUnit(field) }));

  type Unit = (typeof units)[number];
  const groups = new Map<
    string,
    {
      slots: number[];
      entries: Array<{
        readonly num: bigint;
        readonly index: number;
        readonly unit: Unit;
      }>;
    }
  >();
  for (let index = 0; index < units.length; index += 1) {
    const unit = units[index];
    const match = unit !== undefined ? NUMBERED_KEY_RE.exec(unit.id) : null;
    const digits = match?.[2];
    if (unit === undefined || match === null || digits === undefined) continue;
    const prefix = match[1] ?? '';
    const group = groups.get(prefix) ?? { slots: [], entries: [] };
    group.slots.push(index);
    group.entries.push({ num: BigInt(digits), index, unit });
    groups.set(prefix, group);
  }

  const reordered = [...units];
  for (const { slots, entries } of groups.values()) {
    if (slots.length < 2) continue;
    entries.sort((left, right) =>
      left.num < right.num ? -1 : left.num > right.num ? 1 : left.index - right.index,
    );
    for (let i = 0; i < slots.length; i += 1) {
      const targetIndex = slots[i];
      const sorted = entries[i];
      if (targetIndex !== undefined && sorted !== undefined)
        reordered[targetIndex] = sorted.unit;
    }
  }
  return reordered.flatMap((unit) => unit.items);
}

/**
 * Project an ACP v1 form-mode `requestedSchema` into normalized form fields:
 * - folds an optional unconstrained `<id>_other` or `<id>__other` string field into its parent
 *   choice/multi-choice field as `otherFieldId` (without hiding required fields or breaking
 *   required single-select constraints);
 * - sorts numbered sibling keys sharing a prefix numerically (`q1, q2, ..., q10`) in-place while
 *   preserving the wire order of unrelated fields;
 * - returns `undefined` if any property or schema constraint cannot be faithfully projected.
 */
export function projectAcpElicitationFormFields(
  requestedSchema: unknown,
): AcpElicitationFormField[] | undefined {
  if (
    !isPlainRecord(requestedSchema) ||
    hasAnyDefinedKey(requestedSchema, UNSUPPORTED_KEYS) ||
    hasAnyDefinedKey(requestedSchema, ROOT_EXTRA_KEYS)
  ) {
    return undefined;
  }
  if (requestedSchema.type !== 'object') return undefined;

  const rawProps = Object.hasOwn(requestedSchema, 'properties')
    ? requestedSchema.properties
    : undefined;
  if (rawProps !== undefined && !isPlainRecord(rawProps)) return undefined;
  if (
    rawProps !== undefined &&
    Object.getOwnPropertyNames(rawProps).includes('__proto__')
  ) {
    return undefined;
  }
  const properties = rawProps ?? {};

  const requiredSet = new Set<string>();
  const rawRequired = ownDefined(requestedSchema, 'required');
  if (rawRequired !== undefined) {
    if (!Array.isArray(rawRequired)) return undefined;
    for (const key of rawRequired) {
      if (typeof key !== 'string' || !Object.hasOwn(properties, key)) return undefined;
      requiredSet.add(key);
    }
  }

  const parsedMap = new Map<string, ParsedFormProperty>();
  const orderedIds: string[] = [];
  for (const [id, rawProp] of Object.entries(properties)) {
    const parsed = parseProperty(id, rawProp, requiredSet.has(id));
    if (parsed === undefined) return undefined;
    parsedMap.set(id, parsed);
    orderedIds.push(id);
  }

  const companionByParent = new Map<string, string>();
  const foldedCompanions = new Set<string>();
  for (const id of orderedIds) {
    const entry = parsedMap.get(id);
    if (entry === undefined) continue;
    const eligibleParent =
      (entry.field.kind === 'choice' && !entry.field.required) ||
      (entry.field.kind === 'multi-choice' &&
        (!entry.field.required || (entry.field.minItems ?? 0) === 0));
    if (!eligibleParent) continue;
    const singleId = `${id}_other`;
    const doubleId = `${id}__other`;
    const singleOk =
      !foldedCompanions.has(singleId) &&
      parsedMap.get(singleId)?.isSimpleOptionalText === true;
    const doubleOk =
      !foldedCompanions.has(doubleId) &&
      parsedMap.get(doubleId)?.isSimpleOptionalText === true;
    if (singleOk && doubleOk) continue;
    const companionId = singleOk ? singleId : doubleOk ? doubleId : undefined;
    if (companionId !== undefined) {
      companionByParent.set(id, companionId);
      foldedCompanions.add(companionId);
    }
  }

  const visible: AcpElicitationFormField[] = [];
  for (const id of orderedIds) {
    if (foldedCompanions.has(id)) continue;
    const entry = parsedMap.get(id);
    if (entry === undefined) continue;
    const otherFieldId = companionByParent.get(id);
    visible.push(
      otherFieldId !== undefined ? { ...entry.field, otherFieldId } : entry.field,
    );
  }
  return sortFormFieldsNumerically(visible);
}
