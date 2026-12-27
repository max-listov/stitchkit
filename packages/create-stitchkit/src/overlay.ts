/**
 * What an overlay does to a file that is already there.
 *
 * A project is the clean template, then the layer of its database, then an example. A file of a
 * layer replaces the one before it. The end of a name says otherwise, so that a layer states only
 * what it adds and the rest has one owner:
 *
 * - `name.append` adds its text to the end, with the empty line it begins with;
 * - `name.merge` adds its fields to a JSON file;
 * - `name.sections` replaces the sections of a Markdown file that have the same headings;
 * - `name.diff` changes lines where they stand, found by the lines around them.
 */
const OPERATIONS = ['append', 'merge', 'sections', 'diff'] as const;
export type OverlayOperation = 'replace' | (typeof OPERATIONS)[number];

export function overlayOperation(fileName: string): {
  name: string;
  operation: OverlayOperation;
} {
  const operation = OPERATIONS.find((suffix) => fileName.endsWith(`.${suffix}`));
  return operation
    ? { name: fileName.slice(0, -(operation.length + 1)), operation }
    : { name: fileName, operation: 'replace' };
}

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** What tells the entries of a list apart: a name, or the operation of the surface snapshot. */
function nameOf(value: unknown): unknown {
  if (!isObject(value)) return value;
  return value.name ?? JSON.stringify([value.service, value.action]);
}

/** Fields join, lists join, and an entry with the name of an earlier one takes its place. */
export function mergeJson(base: unknown, added: unknown): unknown {
  if (Array.isArray(base) && Array.isArray(added)) {
    const names = new Set(added.map(nameOf));
    return [...base.filter((entry) => !names.has(nameOf(entry))), ...added];
  }
  if (!isObject(base) || !isObject(added)) return added;
  const merged: JsonObject = { ...base };
  for (const [key, value] of Object.entries(added)) {
    merged[key] = key in base ? mergeJson(base[key], value) : value;
  }
  return merged;
}

interface Section {
  heading: string;
  level: number;
  from: number;
  /** Where the next section of this level, or of one above it, begins. */
  to: number;
}

/** The sections of a Markdown file. A `#` inside a block of code is not a heading. */
function sectionsOf(lines: readonly string[]): Section[] {
  const sections: Section[] = [];
  let fenced = false;
  lines.forEach((line, index) => {
    if (line.startsWith('```')) fenced = !fenced;
    const marks = fenced ? undefined : /^(#+) /.exec(line)?.[1];
    if (!marks) return;
    for (const section of sections) {
      if (section.to === lines.length && section.level >= marks.length)
        section.to = index;
    }
    sections.push({
      heading: line.trim(),
      level: marks.length,
      from: index,
      to: lines.length,
    });
  });
  return sections;
}

export function replaceSections(text: string, replacement: string): string {
  const lines = text.trimEnd().split('\n');
  const added = replacement.trim().split('\n');
  const outer = sectionsOf(added);
  const level = Math.min(...outer.map((section) => section.level));
  for (const section of outer.filter((candidate) => candidate.level === level)) {
    const target = sectionsOf(lines).find(({ heading }) => heading === section.heading);
    if (!target)
      throw new Error(
        `An overlay replaces a section that is not there: ${section.heading}`,
      );
    const body = added.slice(section.from, section.to).join('\n').trimEnd().split('\n');
    const last = target.to === lines.length;
    lines.splice(target.from, target.to - target.from, ...body, ...(last ? [] : ['']));
  }
  return `${lines.join('\n')}\n`;
}

/** A change that has no place in the file, with the lines it looked for. */
export class ChangeHasNoPlace extends Error {
  constructor(readonly hunk: string) {
    super(`These lines are not there:\n${hunk}`);
    this.name = 'ChangeHasNoPlace';
  }
}

/**
 * `source` with every hunk of `diff` applied where its context stands. A hunk that is already
 * there is left as it is, so a change made by hand counts.
 */
export function applyDiff(source: string, diff: string): string {
  let result = source;
  for (const hunk of diff.split(/^@@.*\n/m).slice(1)) {
    const lines = hunk.replace(/\n+$/, '').split('\n');
    const side = (skipped: string) =>
      lines
        .filter((line) => !line.startsWith(skipped))
        .map((line) => `${line.slice(1)}\n`)
        .join('');
    const [before, after] = [side('+'), side('-')];
    if (result.includes(after)) continue;
    if (result.split(before).length !== 2) throw new ChangeHasNoPlace(hunk.trimEnd());
    result = result.replace(before, () => after);
  }
  return result;
}

/** The text of a file after a layer has been over it. */
export function applyOverlay(
  operation: Exclude<OverlayOperation, 'replace'>,
  existing: string,
  content: string,
): string {
  if (operation === 'append') return `${existing.trimEnd()}\n${content}`;
  if (operation === 'sections') return replaceSections(existing, content);
  if (operation === 'diff') return applyDiff(existing, content);
  return `${JSON.stringify(mergeJson(JSON.parse(existing), JSON.parse(content)), undefined, 2)}\n`;
}
