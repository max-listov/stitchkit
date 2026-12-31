/**
 * What a person may see of one call: a name, where it was done, the main value, the result.
 *
 * Data without functions, because the commands of a CLI can come from a server. A value is a text
 * with holes, `{input.botId}` or `{output.users.total}`, and one hole alone is the value itself, so a
 * number stays a number. Nothing the declaration does not name is ever shown, so a key among the
 * arguments and a signed link in the answer stay where they are.
 */
import { z } from 'zod';
import { OperationEffectSchema } from './operation-effect';
import { follow, listedValues, type ShownLead, shownElements } from './shown-schema';
import {
  shownChoices,
  shownParts,
  TextSchema,
  type ToolShownOneValue,
  type ToolShownValue,
  textsOf,
  ValueSchema,
  WordsSchema,
} from './shown-value';
import { madeIssue, ToolShownMadeSchema } from './tool-shown-made';

/** The `_meta` key under which an MCP server lists the declaration beside its tool. */
export const MCP_SHOWN_META_KEY = 'stitchkit/shown';

const BRAND = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** The name of a brand in the one form a reader looks for, or `undefined` for a text that is none. */
export function shownBrand(value: string | number | undefined): string | undefined {
  const name = String(value ?? '').toLowerCase();
  return BRAND.test(name) ? name : undefined;
}

const MediaTypeSchema = z.enum(['image', 'video', 'audio']);

const MediaStateSchema = z.strictObject({
  /** A hole that leads to what the answer calls it. */
  of: TextSchema,
  /** Which of the three each is; `null` for one that is nothing to look at. */
  words: z.record(z.string(), MediaTypeSchema.nullable()),
});

const ShownResultSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('numbers'),
    items: z
      .array(z.strictObject({ name: WordsSchema, value: ValueSchema }))
      .min(1)
      .readonly(),
  }),
  z.strictObject({
    kind: z.literal('list'),
    /** One hole that leads to an array. */
    items: TextSchema,
    /** How many there are in all; the length of `items` when it is not said. */
    total: TextSchema.optional(),
    item: z.strictObject({
      title: ValueSchema,
      note: ValueSchema.optional(),
      value: ValueSchema.optional(),
      /**
       * The brand or service the row is about, by a simple name: `openrouter`, `{item.provider}`.
       * Whoever shows the list may draw its mark, and leaves out one it does not know.
       */
      brand: TextSchema.optional(),
    }),
  }),
  z.strictObject({ kind: z.literal('change'), before: ValueSchema, after: ValueSchema }),
  z.strictObject({
    kind: z.literal('link'),
    title: ValueSchema.optional(),
    url: TextSchema,
  }),
  z.strictObject({
    kind: z.literal('media'),
    /** `image`, `video` or `audio`: written out, taken from the answer, or named by its state. */
    type: z.union([TextSchema, MediaStateSchema]),
    path: TextSchema.optional(),
    url: TextSchema.optional(),
  }),
]);

const VIEW = {
  /** What the operation is called for a person. */
  name: WordsSchema.optional(),
  /** Where it was done: an order, a chat, a site. */
  place: z.union([TextSchema, z.array(TextSchema).min(1).readonly()]).optional(),
  /** The one number or word that answers the call. */
  main: ValueSchema.optional(),
  result: ShownResultSchema.optional(),
  /** What a program made: each work with its name, how it stands and the values the program has of it. */
  made: ToolShownMadeSchema.optional(),
  /**
   * Whether it reads for a person, when the operation says otherwise: a read that keeps a mark of
   * itself is a `write` of the operation. It is told and gives no permission.
   */
  effect: OperationEffectSchema.optional(),
};

export const ToolShownSchema = z.strictObject({
  ...VIEW,
  /** For an operation that does several things: what a person may see of each. */
  action: z
    .strictObject({
      /** One hole that leads to the argument that names the action. */
      of: TextSchema,
      /** By the value of that argument. A case says what differs; the rest is as described above. */
      cases: z.record(z.string(), z.strictObject(VIEW)),
    })
    .optional(),
});

/** What a person may see of a call of this operation. */
export type ToolShown = z.input<typeof ToolShownSchema>;
/** The description of one call, with its action chosen. */
export type ToolShownView = Omit<ToolShown, 'action'>;
/** What a file is: one of the three, or what the answer calls it with their names. */
export type ToolShownMediaType = string | z.input<typeof MediaStateSchema>;

export function isShownMediaType(
  value: unknown,
): value is z.output<typeof MediaTypeSchema> {
  return MediaTypeSchema.safeParse(value).success;
}

/** The schemas the holes of a declaration are checked against. */
export interface ToolShownSchemas {
  /** The path parameters and the arguments: a hole may lead into any of them. */
  readonly input: readonly (z.core.$ZodType | undefined)[];
  readonly output: z.core.$ZodType | undefined;
}

function actionIssue(
  { of, cases }: NonNullable<ToolShown['action']>,
  schemas: ToolShownSchemas,
): string | undefined {
  const [hole, ...more] = shownParts(of);
  if (hole === undefined || typeof hole === 'string' || more.length > 0)
    return `shown.action.of: "${of}" must be one hole that leads to an argument`;
  const [root, ...path] = hole.path;
  const input = schemas.input.filter((schema) => schema !== undefined);
  const found = root === 'input' ? follow(input, path, 'input') : [];
  if (found.length === 0)
    return `shown.action.of: "${of}" leads to no argument of the operation`;
  const values = listedValues(found);
  for (const [action, view] of Object.entries(cases)) {
    if (values !== undefined && !values.has(action))
      return `shown.action.cases.${action}: "${of}" is never "${action}"`;
    const issue = viewIssue(view, schemas, `shown.action.cases.${action}`);
    if (issue !== undefined) return issue;
  }
  return undefined;
}

/**
 * What is wrong with a declaration for an operation with these schemas, or `undefined`. A path is
 * refused only when the schema says that nothing can be there: an open object is not looked into.
 * The form itself is held by the type; one that came from elsewhere is read by {@link ToolShownSchema}.
 */
export function toolShownIssue(
  { action, ...view }: ToolShown,
  schemas: ToolShownSchemas,
): string | undefined {
  return viewIssue(view, schemas, 'shown') ?? (action && actionIssue(action, schemas));
}

/** A kind of file that no reader could lay out, when the text or the schema says it. */
function mediaTypeIssue(
  type: ToolShownMediaType,
  lead: ShownLead,
  where: string,
): string | undefined {
  const text = typeof type === 'string' ? type : type.of;
  const words = typeof type === 'string' ? {} : type.words;
  const parts = shownParts(text);
  const [only] = parts;
  const values =
    parts.length === 1 && typeof only === 'object'
      ? listedValues(lead(only.path))
      : [text];
  for (const value of values ?? [])
    if (!Object.hasOwn(words, value) && !isShownMediaType(value))
      return `${where}: "${value}" is not image, video or audio; name it: { of: '…', words: { ${JSON.stringify(value)}: 'image' } }, or null for nothing to show`;
  return undefined;
}

/** A brand that is written out and is no name would be left out of every row. */
function brandIssue(brand: string | undefined, where: string): string | undefined {
  const isWritten =
    brand !== undefined && shownParts(brand).every((part) => typeof part === 'string');
  return isWritten && shownBrand(brand) === undefined
    ? `${where}: "${brand}" is not a simple name such as openrouter`
    : undefined;
}

function viewIssue(
  shown: ToolShownView,
  schemas: ToolShownSchemas,
  at: string,
): string | undefined {
  const input = schemas.input.filter((schema) => schema !== undefined);
  const output = schemas.output === undefined ? [] : [schemas.output];
  /** What `{item.…}` and `{file.…}` are inside a list. */
  const inside = new Map<string, readonly z.core.$ZodType[]>();
  const lead: ShownLead = ([root = '', ...rest]) => {
    if (root === 'input') return follow(input, rest, 'input');
    if (root === 'output') return follow(output, rest, 'output');
    return follow(inside.get(root) ?? [], rest, 'output');
  };
  const check = (
    where: string,
    value: ToolShownValue | undefined,
  ): string | undefined => {
    const values = value === undefined ? [] : shownChoices<ToolShownOneValue>(value);
    for (const part of values.flatMap(textsOf).flatMap(shownParts)) {
      if (typeof part === 'string') {
        if (/[{}]/.test(part))
          return `${at}.${where}: "${part}" has a brace without its pair`;
      } else if (lead(part.path).length === 0) {
        return `${at}.${where}: "{${part.path.join('.')}}" leads to nothing in the schemas of the operation`;
      }
    }
    return undefined;
  };
  const { place, main, result, made } = shown;
  const outer =
    check('place', place) ??
    check('main', main) ??
    (made && madeIssue(made, { at, check, lead, inside }));
  if (outer !== undefined || result === undefined) return outer;
  switch (result.kind) {
    case 'numbers':
      return result.items
        .map(({ value }, index) => check(`result.items.${index}.value`, value))
        .find((issue) => issue !== undefined);
    case 'list': {
      const issue =
        check('result.items', result.items) ?? check('result.total', result.total);
      if (issue !== undefined) return issue;
      const [only, ...more] = shownParts(result.items);
      const found = only === undefined || typeof only === 'string' ? [] : lead(only.path);
      const item = shownElements(found);
      if (more.length > 0 || item.length === 0)
        return `${at}.result.items: "${result.items}" must be one hole that leads to an array`;
      inside.set('item', item);
      return (
        check('result.item.title', result.item.title) ??
        check('result.item.note', result.item.note) ??
        check('result.item.value', result.item.value) ??
        check('result.item.brand', result.item.brand) ??
        brandIssue(result.item.brand, `${at}.result.item.brand`)
      );
    }
    case 'change':
      return check('result.before', result.before) ?? check('result.after', result.after);
    case 'link':
      return check('result.title', result.title) ?? check('result.url', result.url);
    case 'media':
      if ((result.path === undefined) === (result.url === undefined))
        return `${at}.result: media is given by one of \`path\` and \`url\``;
      return (
        check(
          'result.type',
          typeof result.type === 'string' ? result.type : result.type.of,
        ) ??
        mediaTypeIssue(result.type, lead, `${at}.result.type`) ??
        check('result.path', result.path) ??
        check('result.url', result.url)
      );
  }
}

/** Refuse a declaration that could never show what it promises, where it is declared. */
export function assertToolShown(
  where: string,
  shown: ToolShown | undefined,
  schemas: ToolShownSchemas,
): void {
  const issue = shown === undefined ? undefined : toolShownIssue(shown, schemas);
  if (issue !== undefined) throw new Error(`[stitchkit] ${where}: ${issue}`);
}

/** What `<program> shown` prints. `shown` is read by `describeToolCall`, which checks it. */
export const ToolDescriptionsSchema = z.object({
  tools: z.array(
    z.object({
      /** The name of the tool, the same over MCP and as a command. */
      operation: z.string(),
      /** Whether it only reads; absent when the tool does not say. */
      reads: z.boolean().optional(),
      /** What a person may see of a call; absent when the tool has no description. */
      shown: z.unknown().optional(),
    }),
  ),
});
export type ToolDescriptions = z.output<typeof ToolDescriptionsSchema>;
