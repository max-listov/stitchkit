/**
 * The declaration as a whole: its parts, the rules that hold between them, and
 * the one way to read it. The parts and the boundary rule they hold are in
 * `./declaration`; the variables in `./variable`.
 */
import { z } from 'zod';
import {
  PROJECT_DECLARATION_SCHEMA_VERSION,
  ProjectBuildSchema,
  ProjectIdentitySchema,
  ProjectReleaseSchema,
  type ProjectRequirementPhaseSchema,
  ProjectRequirementSchema,
  type ProjectRole,
  ProjectRoleSchema,
} from './declaration';
import { ProjectEnvVariableSchema, ProjectEnvVariableVersion1Schema } from './variable';

const SemanticVersionSchema = z
  .string()
  .regex(/^\d+\.\d+\.\d+$/, 'Use a semantic version such as 0.1.0');

/**
 * The scaffolder release that generated this repository.
 *
 * Optional on purpose: a repository not created from the starter legitimately
 * omits it, so absence is a real answer rather than a migration gap.
 */
const ProjectStarterSchema = z.strictObject({
  version: SemanticVersionSchema,
});

/** Every field but the version and the variables, which differ between versions. */
const declarationFields = {
  kind: z.enum(['library', 'application']),
  identity: ProjectIdentitySchema,
  starter: ProjectStarterSchema.optional(),
  roles: z.array(ProjectRoleSchema),
  build: ProjectBuildSchema.optional(),
  requires: z.array(ProjectRequirementSchema),
  release: ProjectReleaseSchema,
};

/** What the rules between the fields read; every version of the declaration has it. */
interface DeclarationRuleSubject {
  readonly kind: 'library' | 'application';
  readonly roles: readonly ProjectRole[];
  readonly requires: ReadonlyArray<{
    readonly name: string;
    readonly phases: ReadonlyArray<z.infer<typeof ProjectRequirementPhaseSchema>>;
  }>;
  readonly env: { readonly variables: ReadonlyArray<{ name: string; shape: string }> };
}

/** Why a listener's bindings disagree with the env contract, or `undefined`. */
function listenerBindingProblem(value: DeclarationRuleSubject): string | undefined {
  const shapes = new Map(value.env.variables.map((entry) => [entry.name, entry.shape]));
  for (const role of value.roles) {
    const listener = role.listener;
    if (!listener) continue;
    if (listener.portVariable === listener.bindVariable) {
      return `Role "${role.name}" points its port and its bind address at the same variable "${listener.portVariable}"`;
    }
    const expected: ReadonlyArray<readonly [string, string]> = [
      [listener.portVariable, 'integer'],
      [listener.bindVariable, 'string'],
    ];
    for (const [name, shape] of expected) {
      const declared = shapes.get(name);
      if (declared === undefined) {
        return `Role "${role.name}" listens on "${name}", which env.variables does not declare — a deployment reading this cannot know it has to supply it`;
      }
      if (declared !== shape) {
        return `Role "${role.name}" listens on "${name}", declared as "${declared}" where a ${shape} is needed`;
      }
    }
  }
  return undefined;
}

function isUnique(names: readonly string[]): boolean {
  return new Set(names).size === names.length;
}

/** Every way the fields of a declaration disagree with each other, one message each. */
function declarationProblems(value: DeclarationRuleSubject): string[] {
  const problems: string[] = [];
  if (value.kind === 'application' ? value.roles.length === 0 : value.roles.length > 0) {
    problems.push('An application declares at least one role; a library declares none');
  }
  if (!isUnique(value.roles.map((role) => role.name))) {
    problems.push('Role names must be unique');
  }
  if (!isUnique(value.requires.map((entry) => entry.name))) {
    problems.push('Name each requirement once and list its phases');
  }
  if (!value.requires.every((entry) => isUnique(entry.phases))) {
    problems.push('List each phase of a requirement once');
  }
  if (!isUnique(value.env.variables.map((entry) => entry.name))) {
    problems.push('Declare each environment variable once');
  }
  // A listener names two bindings. The env contract must contain both, with the
  // right shapes, and they must not be the same variable.
  //
  // Without this a declaration can be internally contradictory and still parse:
  // a reader outside the tree is told a role listens on `API_PORT`, looks for it
  // in the contract that lists what a deployment must supply, and does not find
  // it. Nothing fails — the deployment simply starts without a port. The
  // repository's own fixture demonstrated exactly that shape before this check.
  const listener = listenerBindingProblem(value);
  if (listener !== undefined) problems.push(listener);
  return problems;
}

function checkDeclaration(
  value: DeclarationRuleSubject,
  context: { addIssue(issue: { code: 'custom'; message: string }): void },
): void {
  for (const message of declarationProblems(value))
    context.addIssue({ code: 'custom', message });
}

/** The declaration itself. Every field here is true about the code alone. */
export const ProjectDeclarationSchema = z
  .object({
    schemaVersion: z.literal(PROJECT_DECLARATION_SCHEMA_VERSION),
    ...declarationFields,
    /**
     * The variables a deployment must supply, by name and shape, and whether
     * each value is secret.
     *
     * Names only. A default, a coercion or an error message belongs to the
     * project's own validation, which stays the source — this list is derived
     * from it so that a reader without a TypeScript runtime can still see what
     * the project needs.
     */
    env: z.object({ variables: z.array(ProjectEnvVariableSchema) }).strict(),
  })
  .strict()
  .superRefine(checkDeclaration);

/**
 * Version 1, read for one release so a deployment can still read the projects
 * that have not moved, and a release written before they did. Its variables
 * say nothing about secrecy: a reader treats that as unknown, never as "not
 * secret".
 */
const ProjectDeclarationVersion1Schema = z
  .object({
    schemaVersion: z.literal(1),
    ...declarationFields,
    env: z.object({ variables: z.array(ProjectEnvVariableVersion1Schema) }).strict(),
  })
  .strict()
  .superRefine(checkDeclaration);

export type ProjectDeclaration = z.infer<typeof ProjectDeclarationSchema>;
/** A version 1 declaration, as `parseProjectDeclaration` reads it for one release. */
export type ProjectDeclarationVersion1 = z.infer<typeof ProjectDeclarationVersion1Schema>;

/** The declared version, or `undefined` when the source does not carry one. */
const VersionProbeSchema = z.object({ schemaVersion: z.unknown() }).loose();

/**
 * Parse a declaration, refusing an unknown schema version **before** any field
 * is read. Version 2 is the one written; version 1 is read for one release and
 * comes back as itself, with `schemaVersion: 1`, so a reader tells the two
 * apart instead of reading a missing `secret` as `false`.
 *
 * Order matters. The object is strict, so a newer declaration would otherwise
 * report as a list of unrecognised keys — which reads like a broken file rather
 * than a version this build is too old to serve. The version check is
 * fail-closed: an unrecognised version is refused, never assumed compatible.
 */
export function parseProjectDeclaration(
  source: unknown,
): ProjectDeclaration | ProjectDeclarationVersion1 {
  const probe = VersionProbeSchema.safeParse(source);
  const declared = probe.success ? probe.data.schemaVersion : undefined;
  if (declared === 1) return ProjectDeclarationVersion1Schema.parse(source);
  if (declared !== undefined && declared !== PROJECT_DECLARATION_SCHEMA_VERSION) {
    throw new Error(
      `Project declaration schema version ${JSON.stringify(declared)} is not supported — ` +
        `this build understands versions 1 and ${PROJECT_DECLARATION_SCHEMA_VERSION}.`,
    );
  }
  return ProjectDeclarationSchema.parse(source);
}

/** The role with this name, or `undefined`. */
export function findProjectRole(
  declaration: ProjectDeclaration | ProjectDeclarationVersion1,
  name: string,
): ProjectRole | undefined {
  return declaration.roles.find((role) => role.name === name);
}
