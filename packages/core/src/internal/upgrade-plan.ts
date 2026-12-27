/**
 * The consumer upgrade plan: every `### ⚠️ Breaking changes` section an
 * installed → target range crosses, oldest first.
 *
 * Pure over the changelog text. The reader is `stitchkit upgrade`, the binary
 * this package installs; the changelog it reads ships in the package, so a
 * consumer recovers the plan without cloning the repository or being told the
 * range by whoever cut the release.
 */
import {
  affectsLineOf,
  breakingItems,
  type IndentedFenceState,
  parseAffectsLine,
  releaseSectionItems,
  stepIndentedFence,
  type UpgradeAffectsTarget,
} from './upgrade-affects';
import { compareCliVersions, versionOrder } from './version-order';

/** One `- ` item of a release section, with its machine line when it declares one. */
export interface UpgradeItem {
  version: string;
  /** The backticked entrypoints the item leads with. */
  entrypoints: string[];
  /** The item's bold title, or its first line. */
  title: string;
  /** What the item touches; `undefined` for an item written before the `**Affects:**` line. */
  affects: UpgradeAffectsTarget[] | undefined;
  markdown: string;
}

/** One breaking item of a release. */
export interface UpgradeBreakingItem extends UpgradeItem {
  /** The item's own `**Who must act:**`, or its section's. */
  whoMustAct: string;
}

export interface UpgradeBreakingChange {
  version: string;
  whoMustAct: string;
  markdown: string;
  items: UpgradeBreakingItem[];
}

/**
 * The heading that marks a changelog section as breaking. The release gate and `stitchkit upgrade`
 * read it through this one expression, so a heading one accepts is a heading the other finds.
 */
export const BREAKING_HEADING = /^### \s*⚠️?\s*Breaking changes[^\n]*$/m;

const NOT_DECLARED = 'Not declared in this legacy changelog section.';

/**
 * What joins two entrypoints in an item's leading run: `, `, ` and `, `, and `,
 * ` + ` or one space. Both readers of the run — the entrypoints and a fix's title —
 * take it from here.
 */
const ENTRYPOINT_SEPARATOR = '(?:, and |, | and | \\+ | )';

/** The backticked `stitchkit` (or `stitchkit-…` package) entrypoints an item leads with, in order. */
export function leadingEntrypoints(
  item: string,
  accept: (entrypoint: string) => boolean = () => true,
): string[] {
  let rest = item.replace(/^[-*+] /, '').replace(/^\*\*/, '');
  const names: string[] = [];
  for (;;) {
    const match = /^`(stitchkit(?:-[a-z0-9-]+)?(?:\/[a-z0-9][a-z0-9-]*)*)`/.exec(rest);
    const name = match?.[1];
    if (!match || name === undefined || !accept(name)) break;
    names.push(name);
    rest = rest.slice(match[0].length);
    const separator = new RegExp(`^${ENTRYPOINT_SEPARATOR}`).exec(rest);
    if (!separator) break;
    rest = rest.slice(separator[0].length);
  }
  return names;
}

/**
 * The bullet's opening paragraph before any blank line, indented sub-bullet, fenced block, or
 * metadata line. Preserves wrapped historical bullets while keeping sub-bullet details and
 * `**Previously:**` labels out of extracted item titles.
 */
function headlineParagraph(item: string): string {
  const lines = item.split('\n');
  const head: string[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    if (index > 0) {
      if (line.trim() === '') break;
      if (/^[ \t]+[-*+] /.test(line)) break;
      if (/^[ \t]*(?:`{3,}|~{3,})/.test(line)) break;
      if (/^[ \t]*\*\*(?:Affects|Who must act):\*\*/.test(line)) break;
    }
    head.push(line);
  }
  return head.join('\n').trimEnd();
}

function itemTitle(item: string): string {
  const flat = headlineParagraph(item).replace(/\s+/g, ' ').trim();
  const bold = /\*\*(.+?)\*\*/.exec(flat)?.[1];
  if (
    bold !== undefined &&
    !bold.startsWith('Who must act') &&
    !bold.startsWith('Affects')
  )
    return bold.replace(/\.$/, '');
  const first = flat.replace(/^[-*+] /, '').replace(/:$/, '');
  return first.length > 100 ? `${first.slice(0, 99)}…` : first;
}

function proseOutsideFences(markdown: string): string {
  const lines: string[] = [];
  let fence: IndentedFenceState | null = null;
  for (const line of markdown.split('\n')) {
    const stepped = stepIndentedFence(line, fence);
    fence = stepped.fence;
    if (!stepped.isDelimiter && fence === null) lines.push(line);
  }
  return lines.join('\n');
}

function itemAudience(item: string): string | undefined {
  const flat = proseOutsideFences(item).replace(/\s+/g, ' ');
  const who =
    /\*\*Who must act:\*\*\s*(.*?)(?=\s+See \[|\s+→|\s+\*\*Affects:\*\*|$)/.exec(
      flat,
    )?.[1];
  return who?.trim() || undefined;
}

function upgradeItem(
  version: string,
  item: string,
  title: (text: string) => string = itemTitle,
): UpgradeItem {
  const line = affectsLineOf(item);
  return {
    version,
    entrypoints: leadingEntrypoints(item),
    title: title(item.replace(/^[ \t]*\*\*Affects:\*\*.*$/gm, '').trimEnd()),
    affects: line === undefined ? undefined : parseAffectsLine(line),
    markdown: item,
  };
}

/** A fix reads as a sentence: its first one, without the entrypoint it already leads with. */
function fixTitle(item: string): string {
  const flat = headlineParagraph(item)
    .replace(/\s+/g, ' ')
    .replace(/^[-*+] /, '')
    .trim();
  const prefix = new RegExp(
    `^(?:\`stitchkit[^\`]*\`${ENTRYPOINT_SEPARATOR}?)+\\s*[:—-]?\\s*`,
  ).exec(flat);
  const text = flat.slice(prefix?.[0].length ?? 0).replace(/\*\*/g, '');
  const sentence = /^(.*?[.!?])(?:\s|$)/.exec(text)?.[1] ?? text;
  const trimmed = sentence.replace(/[.:]$/, '');
  return trimmed.length > 100 ? `${trimmed.slice(0, 99)}…` : trimmed;
}

function fixedItem(version: string, item: string): UpgradeItem {
  return upgradeItem(version, item, fixTitle);
}

function sectionItems(
  version: string,
  markdown: string,
  sectionAudience: string,
): UpgradeBreakingItem[] {
  return breakingItems(markdown).map(({ markdown: item }) => ({
    ...upgradeItem(version, item),
    whoMustAct: itemAudience(item) ?? sectionAudience,
  }));
}

/** A build made before its release, such as `1.2.0-rc.1` or an archive of a working tree. */
function isPrerelease(version: string): boolean {
  return version.split('+', 1)[0]?.includes('-') ?? false;
}

/** `1.2.0` of `1.2.0-rc.1`. */
function releaseOf(version: string): string {
  return version.replace(/[-+].*$/, '');
}

function assertUpgradeRange(from: string, to: string): void {
  for (const version of [from, to]) {
    if (compareCliVersions(version, version) === undefined)
      throw new Error(`Expected an exact semver, received "${version}"`);
  }
  // Two builds before one release have no order of their own: their suffix is a digest of the tree.
  const buildsOfOneRelease =
    from !== to &&
    isPrerelease(from) &&
    isPrerelease(to) &&
    releaseOf(from) === releaseOf(to);
  if (!buildsOfOneRelease && versionOrder(from, to) >= 0)
    throw new Error(`Upgrade range must increase: ${from} → ${to}`);
}

const WHO_MUST_ACT_BLOCK =
  /^\*\*Who must act:\*\*\s*([\s\S]*?)(?=\n\s*\n|\n[ \t]*[-*+] |\n#{4,6} |$(?![\s\S]))/m;

/** Extract the body of the `### ⚠️ Breaking changes` section, ignoring headings inside fences. */
export function extractBreakingSection(body: string): string | undefined {
  const lines = body.split('\n');
  let fence: IndentedFenceState | null = null;
  let collecting = false;
  const collected: string[] = [];
  for (const line of lines) {
    const stepped = stepIndentedFence(line, fence);
    fence = stepped.fence;
    if (!stepped.isDelimiter && fence === null) {
      if (!collecting) {
        if (BREAKING_HEADING.test(line)) collecting = true;
        continue;
      }
      if (/^### /.test(line)) break;
    }
    if (collecting) collected.push(line);
  }
  return collecting ? collected.join('\n').trim() : undefined;
}

/**
 * The changelog bodies of the releases in the exact range `from` (exclusive) → `to` (inclusive). A
 * build made before its release has its changes under `[Unreleased]`, and they are given its version.
 */
function releasesInRange(
  changelog: string,
  from: string,
  to: string,
): { version: string; body: string }[] {
  assertUpgradeRange(from, to);
  const lines = changelog.split('\n');
  const releases: { version: string; startLine: number }[] = [];
  let fence: IndentedFenceState | null = null;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    const stepped = stepIndentedFence(line, fence);
    fence = stepped.fence;
    if (stepped.isDelimiter || fence !== null) continue;
    const match = /^## \[(\d+\.\d+\.\d+|Unreleased)\].*$/.exec(line);
    if (match?.[1] !== undefined) releases.push({ version: match[1], startLine: index });
  }
  const found: { version: string; body: string }[] = [];
  for (const [index, release] of releases.entries()) {
    const unreleased = release.version === 'Unreleased';
    const crossed = unreleased
      ? isPrerelease(to)
      : versionOrder(release.version, from) > 0 &&
        versionOrder(release.version, releaseOf(to)) <= 0;
    if (!crossed) continue;
    const endLine = releases[index + 1]?.startLine ?? lines.length;
    found.push({
      version: unreleased ? to : release.version,
      body: lines.slice(release.startLine + 1, endLine).join('\n'),
    });
  }
  return found;
}

/** Extract every breaking section crossed by an exact `from` (exclusive) → `to` (inclusive) upgrade. */
export function planUpgrade(
  changelog: string,
  from: string,
  to: string,
): UpgradeBreakingChange[] {
  const changes: UpgradeBreakingChange[] = [];
  for (const { version, body } of releasesInRange(changelog, from, to)) {
    const markdown = extractBreakingSection(body);
    if (markdown === undefined) continue;
    const who = WHO_MUST_ACT_BLOCK.exec(markdown);
    const whoMustAct = who?.[1]?.replace(/\s+/g, ' ').trim() ?? NOT_DECLARED;
    changes.push({
      version,
      whoMustAct,
      markdown,
      items: sectionItems(version, markdown, whoMustAct),
    });
  }
  return changes.sort((left, right) => versionOrder(left.version, right.version));
}

/** The items of every `### Fixed` section of a release body. */
export function fixedItems(version: string, body: string): UpgradeItem[] {
  return releaseSectionItems(body, 'Fixed').map(({ markdown }) =>
    fixedItem(version, markdown),
  );
}

/** The fixes of an exact `from` (exclusive) → `to` (inclusive) upgrade, oldest first. */
export interface UpgradeFixes {
  /** Fixes that name what they touch. */
  declared: UpgradeItem[];
  /** Fixes of the range that carry no machine line, before the rule that asks for one. */
  withoutAffects: number;
}

export function planFixes(changelog: string, from: string, to: string): UpgradeFixes {
  const releases = releasesInRange(changelog, from, to).sort((left, right) =>
    versionOrder(left.version, right.version),
  );
  const all = releases.flatMap(({ version, body }) => fixedItems(version, body));
  return {
    declared: all.filter((item) => item.affects !== undefined),
    withoutAffects: all.filter((item) => item.affects === undefined).length,
  };
}

export function renderUpgradePlan(
  changes: readonly UpgradeBreakingChange[],
  from: string,
  to: string,
): string {
  const header = `# StitchKit upgrade ${from} → ${to}`;
  if (changes.length === 0) return `${header}\n\nNo breaking sections in this range.\n`;
  return `${header}\n\n${changes
    .map(
      (change) =>
        `## ${change.version}\n\n**Who must act:** ${change.whoMustAct}\n\n${change.markdown.replace(WHO_MUST_ACT_BLOCK, '').trim()}`,
    )
    .join('\n\n')}\n`;
}
