import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  type AsyncPublicChangelogRule,
  type PublicChangelogFinding,
  rewriteChangelogRelativeLinks,
} from 'stitchdevkit/release';
import {
  buildLibraryReleaseNotes,
  defaultLinkBaseDir,
  GITHUB_RELEASE_MAX_BODY_BYTES,
  type RelativeLinkExistsCheck,
} from 'stitchdevkit/release/library';
import { extractReleaseNotes, releasedVersionsInOrder } from './release-notes';
import {
  defaultChangelogWarningReporter,
  publicChangelogPolicyFor,
  usesPublicChangelogStandard,
} from './release-public-changelog';
import {
  type ReleasePlan,
  releasePlanForTag,
  releaseTagForTarget,
} from './release-train';

const DEFAULT_GITHUB_REPOSITORY = 'max-listov/stitchkit';
const DEFAULT_GITHUB_ORIGIN = 'https://github.com';

/**
 * Clean GitHub Release title without duplicating the package prefix:
 * `stitchkit v0.138.1`, `create-stitchkit v0.9.7`, `stitchkit-tui v0.5.13`.
 */
export function githubReleaseTitle(
  plan: Pick<ReleasePlan, 'packageName' | 'version'>,
): string {
  return `${plan.packageName} v${plan.version}`;
}

export interface BuildGithubReleaseBodyInput {
  readonly root: string;
  readonly tag: string;
  readonly repository?: string;
  readonly githubOrigin?: string;
  readonly previousTag?: string | null;
  readonly exists?: RelativeLinkExistsCheck;
  readonly extraRules?: readonly AsyncPublicChangelogRule[];
  readonly maxBodyBytes?: number;
  readonly onWarning?: (warning: PublicChangelogFinding) => void;
}

/**
 * Assemble the GitHub Release body for `tag`:
 * - Releases at or above `PUBLIC_CHANGELOG_STANDARD_SINCE` delegate validation, relative-link
 *   rewriting from `dirname(changelogPath)` to immutable `blob/<tag>/...` URLs, `Full Changelog`
 *   comparison link, and the 125,000-byte GitHub Release ceiling to StitchDevKit's
 *   `buildLibraryReleaseNotes`.
 * - Older tags below the floor preserve legacy extraction while still rewriting relative links
 *   from `dirname(changelogPath)` and appending `Full Changelog` under the same byte ceiling.
 */
export async function buildGithubReleaseBody(
  input: BuildGithubReleaseBodyInput,
): Promise<string> {
  const plan = releasePlanForTag(input.tag);
  const repository = input.repository ?? DEFAULT_GITHUB_REPOSITORY;
  const githubOrigin = (input.githubOrigin ?? DEFAULT_GITHUB_ORIGIN).replace(/\/+$/, '');
  const linkBaseDir = defaultLinkBaseDir(plan.changelog);
  const onWarning = input.onWarning ?? defaultChangelogWarningReporter(plan.changelog);

  if (usesPublicChangelogStandard(plan.target, plan.version)) {
    return buildLibraryReleaseNotes({
      root: input.root,
      changelogPath: plan.changelog,
      version: plan.version,
      tag: input.tag,
      repository,
      githubOrigin,
      linkBaseDir,
      policy: publicChangelogPolicyFor(),
      onWarning,
      ...(input.previousTag !== undefined ? { previousTag: input.previousTag } : {}),
      ...(input.exists !== undefined ? { exists: input.exists } : {}),
      ...(input.extraRules !== undefined ? { extraRules: input.extraRules } : {}),
      ...(input.maxBodyBytes !== undefined ? { maxBodyBytes: input.maxBodyBytes } : {}),
    });
  }

  const changelog = await readFile(join(input.root, plan.changelog), 'utf8');
  const notes = extractReleaseNotes(changelog, plan.version);
  const rewritten = rewriteChangelogRelativeLinks(notes, {
    repository,
    ref: input.tag,
    linkBaseDir,
    githubOrigin,
  });

  const released = releasedVersionsInOrder(changelog);
  const index = released.indexOf(plan.version);
  const previousVersion = index >= 0 ? released[index + 1] : undefined;
  const prevTag =
    input.previousTag !== undefined
      ? input.previousTag
      : previousVersion !== undefined
        ? releaseTagForTarget(plan.target, previousVersion)
        : null;
  const fullChangelog =
    prevTag === null
      ? null
      : `**Full Changelog:** ${githubOrigin}/${repository}/compare/${prevTag}...${input.tag}`;
  const full =
    fullChangelog === null ? `${rewritten}\n` : `${rewritten}\n\n${fullChangelog}\n`;
  const maxBodyBytes = input.maxBodyBytes ?? GITHUB_RELEASE_MAX_BODY_BYTES;
  if (Buffer.byteLength(full, 'utf8') <= maxBodyBytes) return full;

  const changelogBlobUrl = `${githubOrigin}/${repository}/blob/${input.tag}/${plan.changelog}`;
  const fallbackNotice = `Full release notes exceed the GitHub Release body limit (${maxBodyBytes} bytes). Read the complete notes in [\`${plan.changelog}\`](${changelogBlobUrl}).`;
  const withCompare =
    fullChangelog === null
      ? `${fallbackNotice}\n`
      : `${fallbackNotice}\n\n${fullChangelog}\n`;
  if (Buffer.byteLength(withCompare, 'utf8') <= maxBodyBytes) return withCompare;
  return `${fallbackNotice}\n`;
}
