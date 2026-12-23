import type {
  AsyncPublicChangelogRule,
  PublicChangelogFinding,
} from 'stitchdevkit/release';
import type { RelativeLinkExistsCheck } from 'stitchdevkit/release/library';
import { extractBreakingSection } from '../packages/core/src/internal/upgrade-plan';
import { git } from './local-git';
import {
  AFFECTS_LINE_SINCE,
  AFFECTS_NAMES_SINCE,
  AFFECTS_PRODUCERS_SINCE,
  assertAffectsNamesExist,
  assertAffectsProducersNamed,
  assertBreakingAffects,
  assertFixedAffects,
  FIXED_AFFECTS_SINCE,
  PUBLIC_SURFACE_PATH,
  PUBLIC_SURFACE_PRODUCERS_PATH,
  type PublicSurface,
  parsePublicSurface,
  parsePublicSurfaceProducers,
  previousCoreSurface,
} from './release-affects-names';
import {
  assertTrainCarriesItsCompanions,
  readFromReleaseTags,
} from './release-companions';
import {
  assertStarterMigrationMarkers,
  STARTER_MIGRATION_MARKERS_SINCE,
} from './release-derived';
import {
  assertLockfileWorkspaceVersions,
  lockedWorkspaceVersion,
  manifestVersion,
  WORKSPACE_PACKAGE_DIRS,
} from './release-lockfile';
import {
  assertBreakingAudience,
  assertMigrationSection,
  assertVersionCalibre,
  comparePreOneVersions,
  extractReleaseNotes,
} from './release-notes';
import {
  existsFromReader,
  existsInCommit,
  existsInWorkingTree,
  throwingRule,
  usesPublicChangelogStandard,
  validateReleasePublicChangelog,
} from './release-public-changelog';
import {
  assertTrainHonoursStarterFollowUp,
  pendingStarterFollowUp,
} from './release-starter-follow-up';
import { assertReleaseMetadataOnly, isReleaseCommitSubject } from './release-subject';
import {
  RELEASE_TARGETS,
  type ReleasePlan,
  type ReleaseTrain,
  ReleaseTrainSchema,
  releasePlanForTag,
  releaseTagForTarget,
  releaseTrainEntry,
} from './release-train';
import { assertPackagesChanged } from './release-unchanged';
import {
  assertStarterLockfileIsCurrent,
  type FetchLike,
  type ReleaseTreeReader,
  readFromWorkingTree,
  readStarterResolution,
} from './starter-lockfile';
import { assertAgentTuiAcceptsTheFramework } from './starter-tui';
import {
  assertBreakingReleaseMetadata,
  BREAKING_METADATA_SINCE,
} from './surface-cadence';

export interface ReleaseCandidateIdentity extends ReleasePlan {
  schemaVersion: 1;
  sha: string;
  tag: string;
  ci: {
    workflow: 'ci.yml';
    event: 'push';
    headSha: string;
  };
  publication: {
    workflow: 'release.yml';
    event: 'push';
    tag: string;
  };
}

/** Stable identity shared by an in-flight CI attempt and later publication. */
export function releaseCandidateIdentity(
  plan: ReleasePlan,
  sha: string,
): ReleaseCandidateIdentity {
  const tag = releaseTagForTarget(plan.target, plan.version);
  return {
    schemaVersion: 1,
    ...plan,
    sha,
    tag,
    ci: { workflow: 'ci.yml', event: 'push', headSha: sha },
    publication: { workflow: 'release.yml', event: 'push', tag },
  };
}

/**
 * How the release-metadata gate reaches the registry.
 *
 * Injectable so the WIRING can be checked without a network: a starter tag
 * reaches the registry and a core tag does not, and neither is visible from
 * the pieces.
 */
export interface ValidateReleaseTagOptions {
  fetch?: FetchLike;
  /**
   * The mutable registry check belongs to candidate creation. A tag workflow
   * consumes the exact candidate CI already approved and must remain rerunnable
   * after another package in the same train becomes public.
   */
  checkStarterLockfile?: boolean;
  /**
   * Which tree to judge. The working tree by default; a pre-push check reads
   * the commit being pushed, because that is what the push publishes.
   */
  read?: ReleaseTreeReader;
  /**
   * The public surface of the previous core release, which `**Affects:**` names a release removes
   * are found in. Read from the repository's release tags by default.
   */
  previousSurface?: () => Promise<PublicSurface>;
  /**
   * Relative-link target existence check used by the public changelog gate (working tree by
   * default, `git cat-file -e` for commit validation, or a custom seam in tests/rehearsals).
   */
  exists?: RelativeLinkExistsCheck;
  /** Optional sink for non-blocking public changelog soft warnings (defaults to stderr). */
  onWarning?: (warning: PublicChangelogFinding) => void;
}

/** Where ADR 0103's maturity table lives — the one list of stable entrypoints. */
export const MATURITY_TABLE_PATH = 'docs/guide/getting-started.md';

/** The entrypoints `stitchkit` publishes, from the `exports` of its manifest. */
export function publishedEntrypoints(manifest: string): Set<string> {
  const parsed: unknown = JSON.parse(manifest);
  const exports =
    typeof parsed === 'object' && parsed !== null
      ? Reflect.get(parsed, 'exports')
      : undefined;
  const names = new Set<string>();
  if (typeof exports !== 'object' || exports === null) return names;
  for (const key of Object.keys(exports))
    names.add(key === '.' ? 'stitchkit' : `stitchkit/${key.replace(/^\.\//, '')}`);
  return names;
}

export async function validateReleaseTag(
  root: string,
  tag: string,
  options: ValidateReleaseTagOptions = {},
): Promise<ReleasePlan & { notes: string }> {
  const plan = releasePlanForTag(tag);
  const read = options.read ?? readFromWorkingTree(root);
  const packageVersion = manifestVersion(
    await read(`${plan.packageDir}/package.json`),
    plan.packageDir,
  );
  if (packageVersion !== plan.version) {
    throw new Error(
      `${tag} does not match ${plan.packageName} package version ${packageVersion}`,
    );
  }
  const exists =
    options.exists ??
    (options.read ? existsFromReader(options.read) : existsInWorkingTree(root));
  const notes = await assertReleaseNotesMetadata(
    plan,
    read,
    options.previousSurface ?? (() => previousCoreSurface(root, plan.version)),
    {
      root,
      exists,
      ...(options.onWarning !== undefined ? { onWarning: options.onWarning } : {}),
    },
  );
  // A starter release is the range AND the lockfile. Only the release channel
  // checks this: outside a release a lockfile lagging its range is legitimate.
  if (plan.target === 'create-stitchkit' && options.checkStarterLockfile !== false) {
    await assertStarterLockfileIsCurrent(root, options.fetch, read);
    await assertAgentTuiAcceptsTheFramework(root, options.fetch, read);
  }
  const lock = await read('bun.lock');
  const manifests: Record<string, string> = {};
  for (const directory of WORKSPACE_PACKAGE_DIRS) {
    // A release from before a package existed is checked too, and its lockfile does not name it.
    if (directory !== plan.packageDir && lockedWorkspaceVersion(lock, directory) === null)
      continue;
    manifests[directory] = manifestVersion(
      await read(`${directory}/package.json`),
      directory,
    );
  }
  assertLockfileWorkspaceVersions(lock, manifests);
  return { ...plan, notes };
}

/** StitchKit-specific rules layered onto StitchDevKit's public changelog validator via `extraRules`. */
export function stitchkitChangelogExtraRules(input: {
  readonly plan: ReleasePlan;
  readonly changelog: string;
  readonly read: ReleaseTreeReader;
  readonly previousSurface: () => Promise<PublicSurface>;
}): readonly AsyncPublicChangelogRule[] {
  const { plan, changelog, read, previousSurface } = input;
  const rules: AsyncPublicChangelogRule[] = [];
  if (plan.target === 'core') {
    rules.push(
      throwingRule('breaking-release-metadata', async (ctx) => {
        if (
          extractBreakingSection(ctx.sectionBody) !== undefined &&
          comparePreOneVersions(plan.version, BREAKING_METADATA_SINCE) >= 0
        ) {
          assertBreakingReleaseMetadata({
            changelog,
            guide: await read(MATURITY_TABLE_PATH),
            version: plan.version,
          });
        }
      }),
      throwingRule('core-affects', async (ctx) => {
        const entrypoints = publishedEntrypoints(
          await read(`${plan.packageDir}/package.json`),
        );
        if (comparePreOneVersions(plan.version, AFFECTS_LINE_SINCE) >= 0)
          assertBreakingAffects(ctx.sectionBody, plan.version, entrypoints);
        if (comparePreOneVersions(plan.version, FIXED_AFFECTS_SINCE) >= 0)
          assertFixedAffects(ctx.sectionBody, plan.version, entrypoints);
        if (comparePreOneVersions(plan.version, AFFECTS_NAMES_SINCE) >= 0)
          assertAffectsNamesExist(ctx.sectionBody, plan.version, {
            tree: parsePublicSurface(await read(PUBLIC_SURFACE_PATH)),
            previous: await previousSurface(),
          });
        if (comparePreOneVersions(plan.version, AFFECTS_PRODUCERS_SINCE) >= 0)
          assertAffectsProducersNamed(
            ctx.sectionBody,
            plan.version,
            parsePublicSurfaceProducers(await read(PUBLIC_SURFACE_PRODUCERS_PATH)),
          );
      }),
    );
  }
  rules.push(
    throwingRule('migration-guide', async (ctx) => {
      const channel = RELEASE_TARGETS[plan.target].migration;
      const migrationGuide = await read(channel.guidePath);
      assertMigrationSection(migrationGuide, plan.version, ctx.sectionBody, channel);
      if (
        plan.target === 'create-stitchkit' &&
        comparePreOneVersions(plan.version, STARTER_MIGRATION_MARKERS_SINCE) >= 0
      ) {
        assertStarterMigrationMarkers(
          migrationGuide,
          await read(RELEASE_TARGETS.core.changelog),
        );
      }
    }),
  );
  return rules;
}

export interface AssertReleaseNotesMetadataOptions {
  readonly root?: string;
  readonly exists?: RelativeLinkExistsCheck;
  readonly onWarning?: (warning: PublicChangelogFinding) => void;
}

/**
 * Every check a release makes of its notes and migration guide, in one place:
 * at/above `PUBLIC_CHANGELOG_STANDARD_SINCE` delegates common checks to StitchDevKit's
 * `validatePublicChangelogSection` + `resolveChangelogRelativePath` (via `exists`) and layers StitchKit's
 * `**Affects:**`, maturity metadata, and migration-guide rules via `extraRules`; older tags keep
 * the legacy extraction/calibre/audience path so historical releases stay valid.
 */
export async function assertReleaseNotesMetadata(
  plan: ReleasePlan,
  read: ReleaseTreeReader,
  previousSurface: () => Promise<PublicSurface>,
  options: AssertReleaseNotesMetadataOptions = {},
): Promise<string> {
  const changelog = await read(plan.changelog);
  if (usesPublicChangelogStandard(plan.target, plan.version)) {
    const validated = await validateReleasePublicChangelog({
      root: options.root ?? process.cwd(),
      plan,
      changelog,
      exists: options.exists ?? existsFromReader(read),
      extraRules: stitchkitChangelogExtraRules({
        plan,
        changelog,
        read,
        previousSurface,
      }),
      ...(options.onWarning !== undefined ? { onWarning: options.onWarning } : {}),
    });
    return validated.sectionBody;
  }
  const notes = extractReleaseNotes(changelog, plan.version);
  assertVersionCalibre(changelog, plan.version);
  assertBreakingAudience(notes, plan.version);
  const rules = stitchkitChangelogExtraRules({ plan, changelog, read, previousSurface });
  for (const rule of rules) {
    const findings = await rule({
      version: plan.version,
      previousVersion: null,
      date: null,
      headingLine: 1,
      sectionBody: notes,
      summary: null,
      hasBreaking: extractBreakingSection(notes) !== undefined,
      breakingMarkers: [],
      sections: [],
      relativeLinks: [],
    });
    const first = findings.find((entry) => entry.severity === 'error');
    if (first !== undefined) throw new Error(first.message);
  }
  return notes;
}

/** Read one file out of a commit, so a pre-push check judges what is on the wire. */
export function readFromCommit(root: string, sha: string): ReleaseTreeReader {
  return (relativePath) => git(root, ['show', `${sha}:${relativePath}`]);
}

export interface ValidateReleaseCommitOptions extends ValidateReleaseTagOptions {
  /** The files the metadata commit changes. When given, it must hold release metadata only. */
  changedFiles?: (sha: string) => Promise<readonly string[]>;
  /**
   * Judge the train against the releases already tagged: refuse a package whose packed files
   * equal its previous release, a train a published sibling's frozen range would refuse, and a
   * train other than the follow-up starter the newest core tag promised. Push-time only — a past release commit is not re-judged by tags made after it.
   */
  compareWithPublished?: boolean;
}

/**
 * The metadata gate, run against a release COMMIT instead of a tag, at the
 * only moment it is still cheap to act on: a missing `**Who must act:**` line
 * is one file read in milliseconds, but after the push the commit is public
 * and repairing it costs a second full gate and a second CI run.
 *
 * The version comes from the tree being pushed: the manifest is what publishes.
 */
export async function validateReleaseCommit(
  root: string,
  commit: { sha: string; subject: string; metadataSha?: string },
  options: ValidateReleaseCommitOptions = {},
): Promise<ReleasePlan & { notes: string }> {
  if (!isReleaseCommitSubject(commit.subject)) {
    throw new Error(
      `not a release commit subject: ${JSON.stringify(commit.subject.trim())}`,
    );
  }
  const read = options.read ?? readFromCommit(root, commit.sha);
  const exists =
    options.exists ??
    (options.read ? existsFromReader(options.read) : existsInCommit(root, commit.sha));
  const metadataSha = commit.metadataSha ?? commit.sha;
  if (options.changedFiles) {
    assertReleaseMetadataOnly(metadataSha, await options.changedFiles(metadataSha));
  }
  const train = ReleaseTrainSchema.parse(JSON.parse(await read('release-train.json')));
  // Tree-local, so it holds everywhere the train is judged — including the
  // candidate path, which deliberately skips the mutable registry checks.
  await assertTrainDoesNotOutrunTheStarter(root, train, read);
  if (options.compareWithPublished) {
    await assertPackagesChanged(root, train, read, commit.sha);
    await assertTrainCarriesItsCompanions(train, read, readFromReleaseTags(root));
    await assertTrainHonoursStarterFollowUp(
      root,
      train,
      read,
      await pendingStarterFollowUp(root),
    );
  }
  let first: (ReleasePlan & { notes: string }) | undefined;
  for (const release of train.releases) {
    const plan = await validateReleaseTag(
      root,
      releaseTagForTarget(release.target, release.version),
      { ...options, read, exists },
    );
    first ??= plan;
  }
  if (!first) throw new Error('release train has no targets');
  return first;
}

/**
 * Refuse a train that publishes a framework the starter in it is required to pin.
 *
 * The starter's lockfile can only resolve a version npm already serves — it is
 * written by `bun install`, which fetches. So a train carrying both core@X and
 * the starter, where X satisfies the starter's range, states two things that
 * cannot both be true: the lockfile must resolve the newest version the range
 * allows (which becomes X the moment the train publishes it), and the lockfile
 * cannot name X before that publication. The answer is not a cleverer moment to
 * ask npm — the starter belongs in a LATER train than the framework it tracks.
 *
 * The check stays narrow on purpose: a starter deliberately targeting an older
 * minor is unaffected by a new minor of the framework, so the two ride together
 * without conflict.
 */
export async function assertTrainDoesNotOutrunTheStarter(
  root: string,
  train: ReleaseTrain,
  read: ReleaseTreeReader,
): Promise<void> {
  const core = releaseTrainEntry(train, 'core');
  const starter = releaseTrainEntry(train, 'create-stitchkit');
  if (!core || !starter) return;
  const { range } = await readStarterResolution(root, read);
  if (!Bun.semver.satisfies(core.version, range)) return;
  throw new Error(
    `This train publishes stitchkit ${core.version} and create-stitchkit ${starter.version} together, and the starter's range "${range}" allows ${core.version}. Its lockfile would have to resolve ${core.version} to be correct, and it cannot: a lockfile can only pin a framework npm already serves. Release the framework in this train, then run \`bun run update:starter\` and release the starter in the next one.`,
  );
}
