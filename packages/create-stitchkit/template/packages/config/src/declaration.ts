import {
  findProjectRole,
  PROJECT_DECLARATION_SCHEMA_VERSION,
  type ProjectDeclaration,
  type ProjectDeclarationVersion1,
  parseProjectDeclaration,
} from 'stitchkit/declaration';
import { z } from 'zod';
import rootManifest from '../../../package.json' with { type: 'json' };
import source from '../../../project.json' with { type: 'json' };

/**
 * Single version of the application, read from the root `package.json` so
 * OpenAPI, MCP and the CLI never drift from the release version.
 */
export const appVersion = z
  .looseObject({ version: z.string().min(1) })
  .parse(rootManifest).version;

/**
 * What this repository says about itself — the one machine-readable statement
 * that is true with no machine in existence.
 *
 * Ports, hosts, addresses, machine paths and supervision policy are NOT here by
 * construction: the schema has nowhere to put them. A deployment supplies those
 * under the variable names the declaration lists.
 */
export const appDeclaration = inCurrentVersion(parseProjectDeclaration(source));

/**
 * The version this StitchKit writes, or a refusal that says how to get there:
 * an older declaration says nothing about which values are secret.
 */
function inCurrentVersion(
  declaration: ProjectDeclaration | ProjectDeclarationVersion1,
): ProjectDeclaration {
  if (declaration.schemaVersion === PROJECT_DECLARATION_SCHEMA_VERSION) return declaration;
  throw new Error(
    `project.json is declaration version ${declaration.schemaVersion}; run \`bun run gen:declaration\` to write version ${PROJECT_DECLARATION_SCHEMA_VERSION}.`,
  );
}

/**
 * This application's API role.
 *
 * Resolved once, here, so the role's own code can read what the declaration
 * says about it — the drain floor above all — instead of restating it. A
 * declaration without the role is a broken declaration, and saying so at
 * startup beats a silent `undefined` deep inside a shutdown path.
 */
const API_ROLE_NAME = 'api';

export const apiRole = (() => {
  const role = findProjectRole(appDeclaration, API_ROLE_NAME);
  if (!role) {
    throw new Error(`project.json declares no "${API_ROLE_NAME}" role.`);
  }
  return role;
})();
