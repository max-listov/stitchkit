/**
 * What an edit of a Swift file asks of a running program: nothing, new bodies for some of its
 * functions, or a new start. The declarations and their places come from the Swift compiler.
 */
import { serializeCanonicalJson } from '../../../internal/canonical-json';
import { isRecord } from '../../../internal/typed';

/** One function or computed property whose body can be replaced while the program runs. */
export interface LiveMember {
  /** The type it belongs to, `Store.Row`; empty for a function of the file. */
  readonly owner: string;
  /** How Swift names it: `body`, `title(_:for:)`. */
  readonly selector: string;
  /** Everything before the body, with `NAME` in place of its name. */
  readonly head: string;
  readonly body: string;
  /** Where the body begins, as an offset in the UTF-8 text. */
  readonly at: number;
  /** The body of a view, which has to be drawn again. */
  readonly view: boolean;
}

/** A Swift file taken apart. */
export interface LiveSource {
  /** What needs a new start when it changes: all but the bodies of the members. */
  readonly skeleton: string;
  readonly members: readonly LiveMember[];
  /** The compiler's answer about it cannot be read, so every edit of it needs a new start. */
  readonly isUnread?: true;
}

/** A file nothing is known of but its text. */
export const unreadLiveSource = (source: string): LiveSource => ({
  skeleton: source,
  members: [],
  isUnread: true,
});

/** What has to be done after an edit. */
export type LivePlan =
  | { readonly kind: 'none' }
  | { readonly kind: 'replace'; readonly members: readonly LiveMember[] }
  | { readonly kind: 'restart'; readonly reason: string };

type Node = Record<string, unknown>;

const TYPES = new Set(['struct_decl', 'class_decl', 'enum_decl', 'actor_decl']);
/** What a replacement must not repeat, because the original has it. */
const DROPPED = new Set(['access_control_attr', 'override_attr', 'final_attr']);
const KEPT = new Set(['custom_attr', 'mutating_attr', 'nonmutating_attr']);
/** Parts of the compiler's answer that change without the program changing. */
const PLACES = new Set(['range', 'decl_context', 'init_context', 'discriminator']);

const nodes = (value: unknown): Node[] =>
  Array.isArray(value) ? value.filter(isRecord) : [];
const text = (value: unknown): string => (typeof value === 'string' ? value : '');

function rangeOf(node: Node): { start: number; end: number } | undefined {
  const { range } = node;
  if (!isRecord(range)) return undefined;
  const { start, end } = range;
  return typeof start === 'number' && typeof end === 'number'
    ? { start, end }
    : undefined;
}

function nameOf(node: Node): { base: string; args?: string[] } {
  const name = isRecord(node.name) ? node.name : {};
  const base = isRecord(name.base_name) ? text(name.base_name.name) : '';
  return Array.isArray(name.args) ? { base, args: name.args.map(text) } : { base };
}

/** Reads the declarations out of `swiftc -frontend -dump-parse -dump-ast-format json`. */
export function readLiveSource(source: string, answer: unknown): LiveSource {
  const bytes = Buffer.from(source);
  const slice = (start: number, end: number) => bytes.subarray(start, end).toString();
  const members: LiveMember[] = [];
  const bodies = new Set<unknown>();

  /** The declaration before its body, without what a replacement must not repeat. */
  function head(node: Node, from: number, nameAt: number, name: string, end: number) {
    let start = from;
    const gone: { at: number; length: number }[] = [];
    for (const attr of nodes(node.attrs)) {
      const kind = text(attr._kind);
      const at = rangeOf(attr)?.start;
      if (at === undefined || !(DROPPED.has(kind) || KEPT.has(kind))) return undefined;
      start = Math.min(start, at);
      if (!DROPPED.has(kind)) continue;
      const word = /^\w+/.exec(slice(at, at + 32))?.[0];
      if (!word) return undefined;
      gone.push({ at, length: word.length });
    }
    if (slice(nameAt, nameAt + Buffer.byteLength(name)) !== name) return undefined;
    let made = '';
    let at = start;
    const edits = [
      ...gone.map((word) => ({ ...word, by: '' })),
      { at: nameAt, length: Buffer.byteLength(name), by: 'NAME' },
    ].sort((left, right) => left.at - right.at);
    for (const edit of edits) {
      made += slice(at, edit.at) + edit.by;
      at = edit.at + edit.length;
    }
    return `${made}${slice(at, end)}`.trim();
  }

  function add(input: {
    node: Node;
    owner: string;
    selector: string;
    name: string;
    from: number;
    nameAt: number;
    body: Node;
    view: boolean;
  }): void {
    const range = rangeOf(input.body);
    if (!range || bytes[range.start] !== 0x7b) return;
    const made = head(input.node, input.from, input.nameAt, input.name, range.start);
    if (made === undefined) return;
    members.push({
      owner: input.owner,
      selector: input.selector,
      head: made,
      body: slice(range.start, range.end + 1),
      at: range.start,
      // `some View` is made by a builder, where the added line is allowed.
      view: input.view && /(?::|->)\s*some\b/.test(made),
    });
    bodies.add(input.body);
  }

  function readFunction(node: Node, owner: string, isView: boolean): void {
    const range = rangeOf(node);
    const { base, args = [] } = nameOf(node);
    if (!range || !isRecord(node.body) || !base) return;
    // The start of the program has already run.
    if (base === 'main' && node.static === true) return;
    const found = /\bfunc\s+/.exec(slice(range.start, range.start + 200));
    if (!found) return;
    const nameAt = range.start + found.index + found[0].length;
    const selector = `${base}(${args.map((arg) => `${arg || '_'}:`).join('')})`;
    const from = range.start;
    const view = isView && selector === 'body(content:)';
    add({ node, owner, selector, name: base, from, nameAt, body: node.body, view });
  }

  function readProperty(node: Node, binding: Node, owner: string, isView: boolean) {
    const nameAt = rangeOf(node)?.start;
    const from = rangeOf(binding)?.start;
    const { base } = nameOf(node);
    const [getter, ...others] = nodes(node.accessors);
    if (nameAt === undefined || from === undefined || !getter || others.length > 0)
      return;
    if (getter.get !== true || !isRecord(getter.body)) return;
    // `var name: Type { … }`, and not `var name: Type { get { … } }`.
    if (rangeOf(getter)?.start !== rangeOf(getter.body)?.start) return;
    const view = isView && base === 'body';
    const { body } = getter;
    add({ node, owner, selector: base, name: base, from, nameAt, body, view });
  }

  function readAll(declarations: Node[], owner: string, isView: boolean): void {
    let binding: Node = {};
    for (const node of declarations) {
      const kind = text(node._kind);
      if (kind === 'pattern_binding_decl') binding = node;
      else if (kind === 'func_decl') readFunction(node, owner, isView);
      else if (kind === 'var_decl') readProperty(node, binding, owner, isView);
      else if (TYPES.has(kind)) readType(node, [owner, nameOf(node).base]);
      else if (kind === 'extension_decl' && node.where_requirements === undefined)
        readType(node, [text(node.extended_type)]);
    }
  }

  function readType(node: Node, path: string[]): void {
    const inside = nodes(node.members);
    const start = rangeOf(node)?.start ?? 0;
    const first =
      inside.map((member) => rangeOf(member)?.start).find((at) => at) ?? start;
    const isView = /:[^{]*\bView(?:Modifier)?\b/.test(
      slice(start, first).split('{')[0] ?? '',
    );
    readAll(inside, path.filter(Boolean).join('.'), isView);
  }

  readAll(nodes(isRecord(answer) ? answer.items : []), '', false);

  let rest = '';
  let at = 0;
  members.sort((left, right) => left.at - right.at);
  for (const member of members) {
    rest += `${slice(at, member.at)}{}`;
    at = member.at + Buffer.byteLength(member.body);
  }
  rest += slice(at, bytes.length);
  return { skeleton: skeletonOf(rest, answer, bodies), members };
}

/** The text outside the bodies without lines of comments, and what the compiler saw there. */
function skeletonOf(rest: string, answer: unknown, bodies: ReadonlySet<unknown>): string {
  const lines = rest
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('//'));
  const seen = (value: unknown): unknown => {
    if (bodies.has(value)) return null;
    if (Array.isArray(value)) return value.map(seen);
    if (!isRecord(value)) return value;
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !PLACES.has(key))
        .map(([key, part]) => [key, seen(part)]),
    );
  };
  const items = isRecord(answer) ? answer.items : [];
  return `${lines.join('\n')}\n${serializeCanonicalJson(seen(items))}`;
}

/** Compares a file with the one the running program was made of. */
export function planLiveEdit(before: LiveSource, after: LiveSource): LivePlan {
  if (before.skeleton !== after.skeleton)
    return {
      kind: 'restart',
      reason: after.isUnread
        ? 'the answer of the Swift compiler about it cannot be read'
        : 'something outside a function body changed',
    };
  const members = after.members.filter(
    (member, index) => member.body !== before.members[index]?.body,
  );
  return members.length === 0 ? { kind: 'none' } : { kind: 'replace', members };
}

/** Every view reads the count of replacements, so a new body is drawn without a new start. */
const LIVE_READ = ' let _ = StitchLiveReload.shared.generation;';

/** The file as the live program compiles it. Its lines keep their numbers. */
export function renderLiveSource(source: string, live: LiveSource): string {
  const bytes = Buffer.from(source);
  let made = '';
  let at = 0;
  for (const member of live.members.filter(({ view }) => view)) {
    made += bytes.subarray(at, member.at + 1).toString() + LIVE_READ;
    at = member.at + 1;
  }
  return made + bytes.subarray(at).toString();
}

/** The Swift file that replaces the members of one file of the module. */
export function renderLiveReplacement(input: {
  source: string;
  fileName: string;
  moduleName: string;
  members: readonly LiveMember[];
  /** Makes the new names unlike all others. */
  mark: string;
}): string {
  const { source, members, mark } = input;
  const imports = [...source.matchAll(/^\s*((?:@\w+\s+)*import\s+[^\n;]+)/gm)].map(
    ([, line = '']) => line.trim(),
  );
  const made = members.map((member, index) => {
    const name = `live_${mark}_${index}_${member.selector.replace(/\W.*$/, '')}`;
    const body = member.view ? `{${LIVE_READ}${member.body.slice(1)}` : member.body;
    const lines = [
      `@_dynamicReplacement(for: ${member.selector})`,
      `${member.head.replace('NAME', name).replace(/\s*\n\s*/g, ' ')} ${body}`,
    ].join('\n');
    return member.owner ? `extension ${member.owner} {\n${lines}\n}` : lines;
  });
  return [
    ...imports,
    `@_private(sourceFile: ${JSON.stringify(input.fileName)}) import ${input.moduleName}`,
    ...made,
    '',
  ].join('\n');
}
