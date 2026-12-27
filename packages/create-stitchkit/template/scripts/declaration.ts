import { resolve } from 'node:path';
import {
  declareEnvVariables,
  PROJECT_DECLARATION_SCHEMA_VERSION,
  type ProjectDeclaration,
  type ProjectEnvVariable,
  parseProjectDeclaration,
} from 'stitchkit/declaration';
import { applicationEnv } from '../packages/config/src/variables';
import source from '../project.json' with { type: 'json' };

/**
 * Everything derived from the project declaration.
 *
 * Environment variables are derived from `applicationEnv` in `variables.ts`;
 * `app-identity.generated.ts` is derived from `project.json`. Independent copies can disagree about required
 * variables or leak internal topology into client bundles. The gate refuses a
 * checked-in file that does not match what this module renders.
 *
 * Roles, commands, readiness and the drain floor are authored there, because they
 * are true of the code.
 */
const root = resolve(import.meta.dir, '..');

/** The declaration on disk, read in the schema version this StitchKit accepts. */
const current = parseProjectDeclaration(source);

/**
 * The variables a deployment must supply, described by StitchKit from the one
 * environment definition: name, shape, whether it is required, whether its
 * value is secret, enum members. Sorted by name, so the declaration reads the
 * same whatever order the definition and a feature overlay declare them in.
 */
export function renderEnvVariables(
  environment: Parameters<typeof declareEnvVariables>[0] = applicationEnv,
): ProjectEnvVariable[] {
  return declareEnvVariables(environment).toSorted((left, right) =>
    left.name.localeCompare(right.name),
  );
}

/**
 * The declaration as it must appear on disk: authored fields plus derived ones,
 * in the version this StitchKit writes.
 */
function renderProjectJson(): string {
  const declaration: ProjectDeclaration = {
    ...current,
    schemaVersion: PROJECT_DECLARATION_SCHEMA_VERSION,
    env: { variables: renderEnvVariables() },
  };
  return `${JSON.stringify(declaration, undefined, 2)}\n`;
}

const IDENTITY_BANNER = `// GENERATED FILE — do not edit.
//
// Rendered from \`project.json\` by \`scripts/declaration.ts\`.
//
// Identity ONLY, inlined rather than imported, because this is the part of the
// declaration a browser may know. Importing the whole declaration from a client
// component would put role commands, working directories, build artifact paths,
// the migration lockfile and every environment variable name into the browser
// bundle — the same mistake as publishing internal topology from a status
// endpoint, made from the other side.
`;

/** Identity alone, safe for the client graph. */
export function renderAppIdentity(): string {
  return `${IDENTITY_BANNER}
export const appIdentity = ${JSON.stringify(current.identity, undefined, 2)};
`;
}

const GENERATED_FILES = {
  'project.json': renderProjectJson,
  'packages/config/src/app-identity.generated.ts': renderAppIdentity,
};

if (import.meta.main) {
  for (const [name, render] of Object.entries(GENERATED_FILES)) {
    await Bun.write(resolve(root, name), render());
    console.log(`Wrote ${name}`);
  }
}
