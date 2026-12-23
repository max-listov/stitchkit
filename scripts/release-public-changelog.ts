import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  type AsyncPublicChangelogRule,
  type PublicChangelogFinding,
  type PublicChangelogPolicy,
  type PublicChangelogRuleContext,
  type PublicChangelogValidation,
  resolveChangelogRelativePath,
  validatePublicChangelogSection,
} from 'stitchdevkit/release';
import {
  defaultLinkBaseDir,
  type RelativeLinkExistsCheck,
} from 'stitchdevkit/release/library';
import { git } from './local-git';
import { comparePreOneVersions, isSubstantiveReleaseNotes } from './release-notes';
import type { ReleasePlan, ReleaseTarget } from './release-train';
import type { ReleaseTreeReader } from './starter-lockfile';

/**
 * The first release of each package held to the unified public Keep a Changelog 2.0.0 standard
 * (mandatory 10–160 char plain-text summary, canonical section headings and order, relative-link
 * existence checks, split-list and Cyrillic refusals, and soft warnings).
 */
export const PUBLIC_CHANGELOG_STANDARD_SINCE: Readonly<Record<ReleaseTarget, string>> = {
  core: '0.138.1',
  'create-stitchkit': '0.9.7',
  tui: '0.5.13',
  macos: '0.1.0',
};

/** Whether `version` of `target` is governed by the strict public changelog standard. */
export function usesPublicChangelogStandard(
  target: ReleaseTarget,
  version: string,
): boolean {
  return comparePreOneVersions(version, PUBLIC_CHANGELOG_STANDARD_SINCE[target]) >= 0;
}

/** Strict public changelog policy for releases at or above `PUBLIC_CHANGELOG_STANDARD_SINCE`. */
export function publicChangelogPolicyFor(): PublicChangelogPolicy {
  return {
    summary: 'required',
    sections: 'required',
    requireDate: false,
    requireBreakingAudience: true,
    enforceVersionCalibre: true,
    forbidSplitBulletLists: true,
    forbidCyrillic: true,
    bulletLengthSoftLimit: 300,
    warnUnlinkedDocPaths: true,
    warnUnlinkedAdrReferences: true,
  };
}

/** Check whether a repo-relative path exists on disk inside `root` (file or directory). */
export function existsInWorkingTree(root: string): RelativeLinkExistsCheck {
  const resolvedRoot = resolve(root);
  return async (repoRelativePath: string): Promise<boolean> => {
    const candidate = resolve(resolvedRoot, repoRelativePath);
    if (candidate !== resolvedRoot && !candidate.startsWith(`${resolvedRoot}/`))
      return false;
    try {
      await stat(candidate);
      return true;
    } catch {
      return false;
    }
  };
}

/** Check whether a repo-relative path exists in Git commit `sha` (blob or tree). */
export function existsInCommit(root: string, sha: string): RelativeLinkExistsCheck {
  return async (repoRelativePath: string): Promise<boolean> => {
    try {
      await git(root, ['cat-file', '-e', `${sha}:${repoRelativePath}`]);
      return true;
    } catch {
      return false;
    }
  };
}

/** Fallback existence seam over an abstract `ReleaseTreeReader` (used by synthetic tests). */
export function existsFromReader(read: ReleaseTreeReader): RelativeLinkExistsCheck {
  return async (repoRelativePath: string): Promise<boolean> => {
    try {
      await read(repoRelativePath);
      return true;
    } catch {
      return false;
    }
  };
}

/** Wrap a throwing StitchKit-specific validator as an `AsyncPublicChangelogRule`. */
export function throwingRule(
  code: string,
  check: (context: PublicChangelogRuleContext) => Promise<void> | void,
): AsyncPublicChangelogRule {
  return async (context) => {
    try {
      await check(context);
      return [];
    } catch (error) {
      const raw = error instanceof Error ? error.message : String(error);
      return [
        {
          severity: 'error',
          code,
          message: raw.trim().length > 0 ? raw : code,
        },
      ];
    }
  };
}

export function defaultChangelogWarningReporter(
  changelogPath: string,
): (warning: PublicChangelogFinding) => void {
  return (warning) => {
    const location =
      warning.line === undefined ? changelogPath : `${changelogPath}:${warning.line}`;
    process.stderr.write(
      `[release] warning ${location}: ${warning.code}: ${warning.message}\n`,
    );
  };
}

function formatPublicChangelogErrors(
  plan: Pick<ReleasePlan, 'changelog' | 'version'>,
  errors: readonly PublicChangelogFinding[],
): string {
  const details = errors
    .map((entry) =>
      entry.line === undefined
        ? `${entry.code}: ${entry.message}`
        : `line ${entry.line}: ${entry.code}: ${entry.message}`,
    )
    .join('\n  ');
  return `${plan.changelog} (${plan.version}) failed public changelog validation:\n  ${details}`;
}

export interface ValidatePublicChangelogReleaseInput {
  readonly root: string;
  readonly plan: ReleasePlan;
  readonly changelog: string;
  readonly exists: RelativeLinkExistsCheck;
  readonly extraRules?: readonly AsyncPublicChangelogRule[];
  readonly onWarning?: (warning: PublicChangelogFinding) => void;
}

/**
 * Validate a release section against the shared StitchDevKit public changelog standard,
 * verifying relative links through `exists` (working tree, commit tree, or synthetic tree)
 * and executing StitchKit-specific `extraRules` (`**Affects:**`, maturity metadata, migrations).
 */
export async function validateReleasePublicChangelog(
  input: ValidatePublicChangelogReleaseInput,
): Promise<PublicChangelogValidation & { readonly sectionBody: string }> {
  const linkBaseDir = defaultLinkBaseDir(input.plan.changelog);
  const policy = publicChangelogPolicyFor();
  const base = validatePublicChangelogSection({
    markdown: input.changelog,
    version: input.plan.version,
    linkBaseDir,
    policy,
  });

  const findings: PublicChangelogFinding[] = [...base.findings];
  if (
    base.sectionBody !== null &&
    !findings.some((entry) => entry.code === 'empty-release-notes') &&
    !isSubstantiveReleaseNotes(base.sectionBody)
  ) {
    findings.push({
      severity: 'error',
      code: 'empty-release-notes',
      message: `Changelog section for ${input.plan.version} carries no substantive notes`,
    });
  }

  for (const link of base.relativeLinks) {
    if (link.rootRelative) continue;
    const resolved = resolveChangelogRelativePath(linkBaseDir, link.path);
    if (!resolved.ok) continue;
    const present = await input.exists(resolved.path);
    if (!present) {
      findings.push({
        severity: 'error',
        code: 'broken-relative-link',
        line: link.line,
        message: `relative link ${JSON.stringify(link.rawTarget)} resolves to missing repository path ${JSON.stringify(resolved.path)}`,
      });
    }
  }

  if (base.context !== null && input.extraRules !== undefined) {
    for (const rule of input.extraRules) {
      findings.push(...(await rule(base.context)));
    }
  }

  const errors = findings.filter((entry) => entry.severity === 'error');
  const warnings = findings.filter((entry) => entry.severity === 'warning');
  const reporter =
    input.onWarning ?? defaultChangelogWarningReporter(input.plan.changelog);
  for (const warning of warnings) reporter(warning);

  if (errors.length > 0 || base.sectionBody === null) {
    throw new Error(formatPublicChangelogErrors(input.plan, errors));
  }

  return {
    ...base,
    ok: true,
    sectionBody: base.sectionBody,
    errors,
    warnings,
    findings,
  };
}
