import { resolve } from 'node:path';
import {
  declareEnvVariables,
  PROJECT_DECLARATION_SCHEMA_VERSION,
  type ProjectDeclaration,
  type ProjectEnvVariable,
  type ProjectRole,
  parseProjectDeclaration,
} from 'stitchkit/declaration';
import * as shutdownBudgets from '../packages/config/src/shutdown';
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
 * Roles, commands, readiness and the drain floor come from the declaration,
 * because they are true of the code. Stop timeouts live in `devkit.config.ts`,
 * and `assertSupervisionAllowsShutdown` enforces that no role's stop timeout is
 * shorter than its full shutdown budget.
 */
const root = resolve(import.meta.dir, '..');

/**
 * The declaration on disk, read in either version: `@app/config` refuses an
 * older one, and this module is what rewrites it.
 */
const current = parseProjectDeclaration(source);

interface SupervisionPolicy {
  restart: boolean;
  /** Must cover every role's FULL termination budget — `assertSupervisionAllowsShutdown`. */
  killTimeoutMs: number;
}

/**
 * Default supervision stop budget checked against `devkit.config.ts` and the
 * declared drain floor.
 */
export const LOCAL_SUPERVISION: SupervisionPolicy = {
  restart: true,
  killTimeoutMs: 30_000,
};

/**
 * What a role spends after its drain floor before the process can exit.
 *
 * The server forces for `forceTimeoutMs` (5s by default) once the grace period
 * ends, and `onComplete` then closes MCP and the database. A supervisor sized to
 * the drain floor alone can kill the role in the middle of that tail. A 15s
 * drain plus 5s of forcing already spends a 20s timeout before cleanup begins.
 */
// Imported, not restated: the role enforces these, and a number in two places
// is two numbers that can disagree about how long shutdown needs.
const { FORCE_BUDGET_MS, CLEANUP_BUDGET_MS } = shutdownBudgets;

/** The shortest time a supervisor may allow this role and still see it finish. */
export function terminationBudgetMs(role: ProjectRole): number {
  return role.drainFloorMs + FORCE_BUDGET_MS + CLEANUP_BUDGET_MS;
}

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
export function renderProjectJson(): string {
  const declaration: ProjectDeclaration = {
    ...current,
    schemaVersion: PROJECT_DECLARATION_SCHEMA_VERSION,
    env: { variables: renderEnvVariables() },
  };
  return `${JSON.stringify(declaration, undefined, 2)}\n`;
}

/**
 * The rule the drain floor exists for: a supervisor must allow at least as long
 * as the role needs to finish — the drain, the force that follows it, and the
 * cleanup after that. A 15s kill timeout against a 30s drain floor cannot allow
 * orderly shutdown, even before forcing and cleanup take their own time.
 */
export function assertSupervisionAllowsShutdown(
  declaration: ProjectDeclaration,
  killTimeoutMs: number,
): void {
  for (const role of declaration.roles) {
    const budget = terminationBudgetMs(role);
    if (budget > killTimeoutMs) {
      throw new Error(
        `Role "${role.name}" needs up to ${budget}ms to finish shutting down (${role.drainFloorMs}ms drain + ${FORCE_BUDGET_MS}ms force + ${CLEANUP_BUDGET_MS}ms cleanup) but supervision allows ${killTimeoutMs}ms — it would be killed mid-shutdown.`,
      );
    }
  }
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

export const GENERATED_FILES = {
  'project.json': renderProjectJson,
  'packages/config/src/app-identity.generated.ts': renderAppIdentity,
};

if (import.meta.main) {
  for (const [name, render] of Object.entries(GENERATED_FILES)) {
    await Bun.write(resolve(root, name), render());
    console.log(`Wrote ${name}`);
  }
}
