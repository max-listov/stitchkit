import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { CYRILLIC, CYRILLIC_RULE, inspectPublicDocument } from './public-docs-hygiene';
import {
  isPublicationTextPath,
  type PublicationScope,
  type PublicationSource,
  publicationScopeOf,
  trackedPublicationBlobs,
  trackedPublicationFiles,
  trackedPublicationText,
} from './publication-privacy-sources';

export {
  isPublicationTextPath,
  type PublicationScope,
  type PublicationSource,
  publicationScopeOf,
  trackedPublicationBlobs,
  trackedPublicationFiles,
  trackedPublicationText,
};

export interface PublicationPrivacyFinding {
  file: string;
  line: number;
  rule: string;
  /** Which question this finding answers; see `SCOPES`. */
  scope: PublicationScope;
}

/**
 * An exemption is granted where it applies and says why.
 *
 * A wider convention list cannot be two things at once. The tracked scope needs
 * zero false positives or it becomes a red check everyone has learned to skip,
 * while a pre-commit scan can live with noise — and one global allowance gets
 * widened until the strict reader stops being strict. Granting the exemption at
 * the occurrence keeps the reason attached to the line it excuses.
 */
export interface PublicationPrivacyExemption {
  file: string;
  rule: string;
  because: string;
}

/**
 * The naming this repository writes on purpose.
 *
 * Supplied rather than compiled in, because the shapes port between
 * repositories and the exemptions do not: adopted elsewhere, this scanner
 * reported 31 findings of which one was real, the other 28 being names the
 * adopting repository writes deliberately and this one does not. A copied gate
 * whose false-positive rate is set by someone else's conventions is a gate
 * nobody keeps.
 *
 * A list of forbidden names would be worse than useless in a public repository:
 * the list is the disclosure. These are the names allowed to look private,
 * never the names known to be.
 */
export interface PublicationPrivacyConventions {
  linuxHomeNames: readonly string[];
  macHomeNames: readonly string[];
  credentialPairs: readonly string[];
  /**
   * This package's own name, from which the private working companion's name is
   * derived rather than written down.
   *
   * The rule is that public source never reveals the companion — so a gate that
   * forbade the literal string would have to contain it, and would be the leak
   * it was added to prevent. Deriving the shape keeps the name out of the tree
   * while still refusing it.
   */
  packageName: string;
}

export const DEFAULT_PUBLICATION_CONVENTIONS: PublicationPrivacyConventions = {
  linuxHomeNames: ['example-user', 'fixture-user', 'runner', 'build'],
  macHomeNames: ['example-user', 'fixture-user'],
  credentialPairs: ['example-user:example-password'],
  packageName: 'example-package',
};

function literal(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function homeAlternatives(names: readonly string[]): string {
  return names.map((name) => `${literal(name)}(?:\\/|\\b)`).join('|');
}

export function privateShapes(
  conventions: PublicationPrivacyConventions = DEFAULT_PUBLICATION_CONVENTIONS,
): ReadonlyArray<{ rule: string; pattern: RegExp }> {
  return [
    {
      rule: 'agent or session routing metadata',
      pattern: /^(?:responsible|target-repo):|\b(?:claude-session)\b/i,
    },
    {
      rule: 'non-synthetic macOS home path',
      pattern: new RegExp(
        `\\/Users\\/(?!${homeAlternatives(conventions.macHomeNames)})[^/\\s]+\\/`,
      ),
    },
    {
      rule: 'non-synthetic Linux home path',
      pattern: new RegExp(
        `\\/home\\/(?!${homeAlternatives(conventions.linuxHomeNames)})[^/\\s]+\\/`,
      ),
    },
    {
      rule: 'private fleet-style node identity',
      pattern:
        /\b[A-Z][A-Z0-9]+-(?:DEV|PROD|PRODUCTION|STAGING|HOST|SERVER|NODE)(?:-[A-Z0-9]+)*\b/,
    },
    {
      // The private working repository holds this project's planning; the
      // source must not name it, require its checkout, or hint at its path.
      // Its path is already refused by the home-directory shapes above — this
      // is the bare name, which they do not see.
      rule: 'private working companion of this repository',
      pattern: new RegExp(`\\b${literal(conventions.packageName)}-dev\\b`, 'i'),
    },
    {
      rule: 'credential embedded in a URL',
      pattern: new RegExp(
        `[a-z][a-z0-9+.-]*:\\/\\/(?!${conventions.credentialPairs.map(literal).join('|')}@)[^\\s/:@]+:[^\\s/@]+@`,
        'i',
      ),
    },
  ];
}

const PRIVATE_SHAPES = privateShapes();

export function inspectPublicationText(
  file: string,
  contents: string,
  options: {
    scope?: PublicationScope;
    shapes?: ReadonlyArray<{ rule: string; pattern: RegExp }>;
  } = {},
): PublicationPrivacyFinding[] {
  const scope = options.scope ?? 'working-tree';
  const findings: PublicationPrivacyFinding[] = [];
  for (const [index, line] of contents.split('\n').entries()) {
    for (const shape of options.shapes ?? PRIVATE_SHAPES) {
      shape.pattern.lastIndex = 0;
      if (shape.pattern.test(line))
        findings.push({ file, line: index + 1, rule: shape.rule, scope });
    }
    if (CYRILLIC.test(line))
      findings.push({ file, line: index + 1, rule: CYRILLIC_RULE, scope });
  }
  for (const found of inspectPublicDocument(file, contents))
    findings.push({ file, scope, ...found });
  return findings;
}

async function filesBelow(root: string): Promise<string[]> {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => null);
  if (!entries) throw new Error(`Publication surface is missing or unreadable: ${root}`);
  const files: string[] = [];
  for (const entry of entries) {
    const target = path.join(root, entry.name);
    if (entry.isDirectory()) files.push(...(await filesBelow(target)));
    else if (entry.isFile()) files.push(target);
    else throw new Error(`Publication surface contains an unsupported entry: ${target}`);
  }
  return files;
}

/**
 * Removes the findings an exemption excuses, and refuses an exemption that
 * excused nothing.
 *
 * An allowance that outlives the line it was written for is worse than no
 * allowance: it silently widens with every edit, and nobody learns that the
 * reason stopped applying.
 */
export function applyPublicationExemptions(
  findings: readonly PublicationPrivacyFinding[],
  exemptions: readonly PublicationPrivacyExemption[],
): PublicationPrivacyFinding[] {
  const used = new Set<number>();
  const kept = findings.filter((finding) => {
    const index = exemptions.findIndex(
      (exemption) => exemption.file === finding.file && exemption.rule === finding.rule,
    );
    if (index === -1) return true;
    used.add(index);
    return false;
  });
  const stale = exemptions.filter((_, index) => !used.has(index));
  if (stale.length > 0) {
    throw new Error(
      `Publication exemption matched nothing: ${stale
        .map((exemption) => `${exemption.file} (${exemption.rule}) — ${exemption.because}`)
        .join('; ')}`,
    );
  }
  return kept;
}

export async function inspectPublicationPaths(input: {
  root: string;
  paths: readonly string[];
  exempt?: ReadonlySet<string>;
  scope?: PublicationScope;
  conventions?: PublicationPrivacyConventions;
  exemptions?: readonly PublicationPrivacyExemption[];
}): Promise<PublicationPrivacyFinding[]> {
  const selected = (
    await Promise.all(
      input.paths.map(async (relative) => {
        const target = path.join(input.root, relative);
        const metadata = await stat(target).catch(() => null);
        if (!metadata) {
          throw new Error(`Publication surface is missing: ${relative}`);
        }
        return metadata.isDirectory() ? await filesBelow(target) : [target];
      }),
    )
  ).flat();
  const findings: PublicationPrivacyFinding[] = [];
  for (const file of selected.sort()) {
    const relative = path.relative(input.root, file);
    if (input.exempt?.has(relative)) continue;
    if (!isPublicationTextPath(relative)) {
      throw new Error(`Publication surface has no declared scanner for: ${relative}`);
    }
    const contents = await readFile(file, 'utf8');
    findings.push(
      ...inspectPublicationText(relative, contents, {
        ...(input.scope ? { scope: input.scope } : {}),
        ...(input.conventions ? { shapes: privateShapes(input.conventions) } : {}),
      }),
    );
  }
  return applyPublicationExemptions(findings, input.exemptions ?? []);
}

/**
 * What this repository writes on purpose, and why each is not a leak.
 *
 * These are names allowed to *look* private, never names known to be. A list of
 * forbidden names would be the disclosure itself in a public repository.
 */
export const STITCHKIT_CONVENTIONS: PublicationPrivacyConventions = {
  // `runner` and `build` are CI-owned; the other two are the fixture vocabulary
  // the tests and the guide already use for a person's home directory.
  linuxHomeNames: ['example-user', 'fixture-user', 'runner', 'build', 'someone'],
  macHomeNames: ['example-user', 'fixture-user', 'someone'],
  // Local-only database credentials that exist in plain sight by design: a
  // throwaway Postgres in CI, and two placeholders that spell out that they are
  // placeholders. A real credential does not look like either.
  credentialPairs: [
    'example-user:example-password',
    'postgres:postgres',
    'USER:PASSWORD',
    'user:password',
  ],
  // The framework package. The companion's name is this plus a suffix, and
  // deriving it is the point: writing it out here would publish it.
  packageName: 'stitchkit',
};

/** Every finding in what git carries, with the exemptions this repository grants. */
export async function inspectTrackedPublication(input: {
  root: string;
  conventions?: PublicationPrivacyConventions;
  exemptions?: readonly PublicationPrivacyExemption[];
  source?: PublicationSource;
}): Promise<PublicationPrivacyFinding[]> {
  const shapes = privateShapes(input.conventions ?? DEFAULT_PUBLICATION_CONVENTIONS);
  const findings: PublicationPrivacyFinding[] = [];
  for (const blob of (await trackedPublicationBlobs(input.root, input.source)).sort(
    (left, right) => (left.file < right.file ? -1 : 1),
  )) {
    findings.push(
      ...inspectPublicationText(blob.file, blob.contents, {
        scope: publicationScopeOf(input.source),
        shapes,
      }),
    );
  }
  return applyPublicationExemptions(findings, input.exemptions ?? []);
}
