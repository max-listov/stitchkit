import {
  type PublicChangelogPolicy,
  validatePublicChangelogSection,
} from 'stitchdevkit/release';
import {
  type IndentedFenceState,
  stepIndentedFence,
} from '../packages/core/src/internal/upgrade-affects';
import { extractBreakingSection } from '../packages/core/src/internal/upgrade-plan';
import { linesOutsideFences } from './markdown-fences';
import { RELEASE_TARGETS, type ReleaseTargetInfo } from './release-train';

const escapeRegExp = (text: string): string =>
  text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const LENIENT_EXTRACTION_POLICY: PublicChangelogPolicy = {
  summary: 'optional',
  sections: 'optional',
  requireDate: false,
  requireBreakingAudience: false,
  enforceVersionCalibre: false,
  forbidSplitBulletLists: false,
  forbidCyrillic: false,
  bulletLengthSoftLimit: null,
  warnUnlinkedDocPaths: false,
  warnUnlinkedAdrReferences: false,
};

function headingOutsideFences(document: string, heading: RegExp): boolean {
  return linesOutsideFences(document).some((line) => heading.test(line));
}

/**
 * A section carries substantive release notes when stripping HTML comments and headings still
 * leaves at least ten alphanumeric characters.
 */
export function isSubstantiveReleaseNotes(notes: string): boolean {
  const meaningful = notes
    .replace(/<!--[\s\S]*?-->/g, '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^#{1,6}\s/.test(line))
    .join('\n');
  return meaningful.replace(/[^\p{L}\p{N}]/gu, '').length >= 10;
}

/**
 * The changelog section of one version. Delegates fence-aware heading extraction (including
 * indented code blocks) to StitchDevKit's `validatePublicChangelogSection`, and refuses lone
 * headings, HTML comments, or stray punctuation.
 */
export function extractReleaseNotes(changelog: string, version: string): string {
  const result = validatePublicChangelogSection({
    markdown: changelog,
    version,
    policy: LENIENT_EXTRACTION_POLICY,
  });
  if (result.sectionBody === null) {
    throw new Error(`Changelog has no non-empty section for ${version}`);
  }
  const notes = result.sectionBody.trim();
  if (!isSubstantiveReleaseNotes(notes)) {
    throw new Error(`Changelog section for ${version} carries no substantive notes`);
  }
  return notes;
}

/** Released versions in changelog order, newest first; fenced examples are not releases. */
export function releasedVersionsInOrder(changelog: string): string[] {
  const versions: string[] = [];
  let fence: IndentedFenceState | null = null;
  for (const line of changelog.split('\n')) {
    const stepped = stepIndentedFence(line, fence);
    fence = stepped.fence;
    if (stepped.isDelimiter || fence !== null) continue;
    const heading = /^## \[(\d+\.\d+\.\d+)\]/.exec(line);
    if (heading?.[1] !== undefined) versions.push(heading[1]);
  }
  return versions;
}

/** Compare dotted numeric versions (`major.minor.patch` or `major.minor`). */
export function comparePreOneVersions(left: string, right: string): number {
  const [leftMajor = 0, leftMinor = 0, leftPatch = 0] = left.split('.').map(Number);
  const [rightMajor = 0, rightMinor = 0, rightPatch = 0] = right.split('.').map(Number);
  if (leftMajor !== rightMajor) return leftMajor - rightMajor;
  if (leftMinor !== rightMinor) return leftMinor - rightMinor;
  return leftPatch - rightPatch;
}

/**
 * Every line of release notes that declares a break: a warning-sign heading, a non-empty
 * `### Removed` section, or a line leading with `Breaking` or `Who must act`. Delegated to
 * StitchDevKit's `validatePublicChangelogSection` so fence and marker rules live in one place.
 */
export function breakingMarkers(notes: string): string[] {
  if (notes.trim() === '') return [];
  const result = validatePublicChangelogSection({
    markdown: `## [0.0.0]\n\n${notes}\n`,
    version: '0.0.0',
    policy: LENIENT_EXTRACTION_POLICY,
  });
  if (result.context === null) {
    const details = result.errors
      .map((entry) => `${entry.code}: ${entry.message}`)
      .join('; ');
    throw new Error(
      details.length > 0
        ? `Cannot inspect release notes: ${details}`
        : 'Cannot inspect release notes',
    );
  }
  return result.context.breakingMarkers.map((marker) => marker.text);
}

/**
 * A breaking change never ships as a patch. The breaking-change policy rests on
 * the caret being a real gate — `^0.56.0` stops before `0.57.0`, so a consumer
 * crosses a break only on purpose. Ship that break as `0.56.1` and every caret
 * consumer takes it on a plain `install`, silently. The reverse (additive
 * shipped as a minor) only costs an upgrade nobody needed, so it is not gated.
 */
export function assertVersionCalibre(changelog: string, version: string): void {
  const markers = breakingMarkers(extractReleaseNotes(changelog, version));
  if (markers.length === 0) return;

  const released = releasedVersionsInOrder(changelog);
  const index = released.indexOf(version);
  if (index === -1) {
    throw new Error(
      `${version} carries release notes but no "## [${version}]" heading in the changelog, so its calibre cannot be checked. Release headings are plain x.y.z.`,
    );
  }
  const previous = released[index + 1];
  if (previous === undefined) return;

  const current = version.split('.').map(Number);
  const prior = previous.split('.').map(Number);
  const isPatchBump =
    current[0] === prior[0] &&
    current[1] === prior[1] &&
    (current[2] ?? 0) > (prior[2] ?? 0);
  if (!isPatchBump) return;

  throw new Error(
    `${version} declares a break (${JSON.stringify(markers[0])}) but is a patch bump from ${previous}. A caret consumer takes a patch on a plain install — bump the minor so crossing the break stays an explicit opt-in.`,
  );
}

/** A migration channel: the upgrade guide a package keeps and the oldest version it has a section for. */
export type MigrationChannel = ReleaseTargetInfo['migration'];

/**
 * A breaking release carries the promoted section that explains it. The
 * changelog says WHAT changed in one mechanical line per item; the upgrade
 * guide says what else stops compiling, which is the half an agent moving a
 * frozen consumer needs. An author writes it under `## Unreleased migration:`,
 * the release commit promotes it, and every queued heading must be promoted
 * with it: a section left queued is overwritten by the next breaking change.
 */
export function assertMigrationSection(
  guide: string,
  version: string,
  releaseNotes: string,
  channel: MigrationChannel = RELEASE_TARGETS.core.migration,
): void {
  if (extractBreakingSection(releaseNotes) === undefined) return;
  if (comparePreOneVersions(version, channel.floor) < 0) return;

  const heading = new RegExp(
    `^## Released migration: ${escapeRegExp(version)}\\s*$`,
    'm',
  );
  if (!headingOutsideFences(guide, heading)) {
    throw new Error(
      `${version} carries a "### ⚠️ Breaking changes" section, so ${channel.guidePath} must carry "## Released migration: ${version}". Promote the "## Unreleased migration: …" heading that describes it in this release commit — an unpromoted section is overwritten by the next breaking change.`,
    );
  }

  const queued = linesOutsideFences(guide).filter((line) =>
    line.startsWith('## Unreleased migration:'),
  ).length;
  if (queued > 0) {
    throw new Error(
      `${channel.guidePath} still carries ${queued} "## Unreleased migration: …" section${queued === 1 ? '' : 's'} after releasing ${version}. Promote every one of them — a section left queued is overwritten by the next breaking change and lost.`,
    );
  }
}

/**
 * A breaking section says who has to act before it says what changed, so a
 * reader planning an upgrade across several minors sees which entry costs a day
 * without reading the change. Delegated to StitchDevKit's `validatePublicChangelogSection`.
 */
export function assertBreakingAudience(releaseNotes: string, version: string): void {
  const section = extractBreakingSection(releaseNotes);
  if (section === undefined) return;
  const result = validatePublicChangelogSection({
    markdown: `## [${version}]\n\n### ⚠️ Breaking changes\n\n${section}\n`,
    version,
    policy: {
      ...LENIENT_EXTRACTION_POLICY,
      requireBreakingAudience: true,
    },
  });
  if (result.errors.some((entry) => entry.code === 'missing-breaking-audience')) {
    throw new Error(
      `${version} carries a "### ⚠️ Breaking changes" section with no "**Who must act:**" line. ` +
        'State who has to change code and who only has to re-read a value — a reader planning an ' +
        'upgrade across several minors cannot tell which entry costs a day, and finds out by doing it.',
    );
  }
  if (result.context === null) {
    const details = result.errors
      .map((entry) => `${entry.code}: ${entry.message}`)
      .join('; ');
    throw new Error(
      details.length > 0
        ? `${version} breaking section could not be parsed: ${details}`
        : `${version} breaking section could not be parsed`,
    );
  }
}
