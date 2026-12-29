import { basename } from 'node:path';
import type { z } from 'zod';
import {
  PROJECT_DECLARATION_SCHEMA_VERSION,
  type ProjectDeclaration,
  ProjectDeclarationSchema,
  ProjectIdentitySchema,
  ProjectSlugSchema,
  parseProjectDeclaration,
} from '../../core/src/entrypoints/declaration';

// The declaration schema is NOT redeclared here. It is imported from the
// framework source and inlined by `bun build` (a relative import is bundled,
// unlike a package import), so the scaffolder writes what the framework will
// read without carrying `stitchkit` as a runtime dependency — and without a
// second copy that drifts the first time the declaration grows a field.
// → ADR 0104
export type { ProjectDeclaration };
export {
  PROJECT_DECLARATION_SCHEMA_VERSION,
  ProjectDeclarationSchema,
  ProjectSlugSchema,
  parseProjectDeclaration,
};

export type ApplicationIdentity = ProjectDeclaration['identity'];

/**
 * The client-safe identity module, byte-identical to what the template's own
 * generator produces.
 *
 * The scaffolder stamps this project's identity into the declaration, and this
 * file is derived from the declaration — so it has to be rewritten in the same
 * pass or the generated project ships the neutral template's name and fails its
 * own generator check. `tests/scaffold.test.ts` pins the two renderers together.
 */
export const APP_IDENTITY_PATH = 'packages/config/src/app-identity.generated.ts';

export function renderAppIdentityModule(identity: ApplicationIdentity): string {
  return `// GENERATED FILE — do not edit.
//
// Rendered from \`project.json\` by \`scripts/declaration.ts\`.
//
// Identity ONLY, inlined rather than imported, because this is the part of the
// declaration a browser may know. Importing the whole declaration from a client
// component would put role commands, working directories, build artifact paths,
// the migration lockfile and every environment variable name into the browser
// bundle — the same mistake as publishing internal topology from a status
// endpoint, made from the other side.

export const appIdentity = ${JSON.stringify(identity, undefined, 2)};
`;
}

function displayNameFromSlug(slug: string): string {
  return slug
    .split('-')
    .map((part) => `${part[0]?.toUpperCase()}${part.slice(1)}`)
    .join(' ');
}

/**
 * The product as part of a name in code: `StitchHome` for the client `createStitchHomeClient`. The
 * display name knows where its words begin; one in another alphabet leaves it to the slug. A name in
 * code cannot start with a digit.
 */
export function productIdentifier({
  slug,
  name,
}: Pick<ApplicationIdentity, 'slug' | 'name'>): string {
  const isPlain = /^[\x20-\x7e]*[a-z][\x20-\x7e]*$/i.test(name);
  const words = (isPlain ? name : slug)
    .split(/[^a-z0-9]+/i)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join('');
  return /^\d/.test(words) ? `App${words}` : words;
}

export function createApplicationIdentity(
  destination: string,
  displayName?: string,
): ApplicationIdentity {
  const directory = basename(destination);
  const slugResult = ProjectSlugSchema.safeParse(directory);
  if (!slugResult.success) {
    throw new Error(
      `Invalid project directory name "${directory}": it becomes the project slug. ${issueText(slugResult.error)}`,
    );
  }
  const slug = slugResult.data;
  const name = displayName?.trim() || displayNameFromSlug(slug);
  const identity = ProjectIdentitySchema.safeParse({
    slug,
    name,
    description: {
      en: `${name} is a production application built with StitchKit.`,
      de: `${name} — eine produktionsreife Anwendung auf StitchKit.`,
    },
  });
  if (!identity.success) {
    throw new Error(`Invalid display name "${name}": ${issueText(identity.error)}`);
  }
  return identity.data;
}

/** A refusal a person reads: each issue's message, with the field it concerns when there is one. */
function issueText(error: z.ZodError): string {
  return error.issues
    .map((issue) =>
      issue.path.length > 0 ? `${issue.path.join('.')}: ${issue.message}` : issue.message,
    )
    .join('; ');
}

/**
 * Give the copied declaration this project's identity and, when supplied,
 * the scaffolder version that materialised it.
 *
 * Only `identity` (and optional `starter`) is written — roles, build,
 * requirements, release steps and environment names are properties of the
 * template's code and travel with it unchanged. The result is re-parsed rather
 * than trusted, in the version the framework writes, so the scaffolder cannot
 * leave behind a declaration the framework would refuse or one in an older
 * version.
 */
export function withIdentity(
  declaration: unknown,
  identity: ApplicationIdentity,
  starterVersion?: string,
): ProjectDeclaration {
  const copied = parseProjectDeclaration(declaration);
  return ProjectDeclarationSchema.parse({
    ...copied,
    // A layer adds its variables at the end; the project's own generator keeps them by name.
    env: {
      variables: copied.env.variables.toSorted((left, right) =>
        left.name.localeCompare(right.name),
      ),
    },
    identity,
    ...(starterVersion !== undefined && { starter: { version: starterVersion } }),
  });
}
