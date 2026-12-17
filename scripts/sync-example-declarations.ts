/**
 * Render each example's project declaration from the template's.
 *
 * An example is an overlay: it replaces some files of the template and keeps the
 * rest. Its declaration is therefore the template's declaration with one thing
 * changed — the environment, because an example may add variables of its own
 * through `features.ts`.
 *
 * Kept by hand, that file drifts the moment a role changes in the template, and
 * the drift only surfaces in the packed lane minutes into a run. So it is
 * generated, like the supervision files, and the gate refuses a stale copy.
 *
 * The derivation itself is the TEMPLATE's — `renderEnvVariables` in its
 * `scripts/declaration.ts` — rather than a second implementation here. One
 * rule for what a variable's shape is, wherever the question is asked. It is
 * handed the example's environment definition — the template's, extended by
 * the example's features — because only a definition knows which variables
 * are secret.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const repositoryRoot = resolve(import.meta.dir, '..');
const scaffolder = resolve(repositoryRoot, 'packages/create-stitchkit');

export const EXAMPLES = ['repository'];

export function declarationPath(example: string): string {
  return resolve(scaffolder, `examples/${example}/project.json`);
}

/** The exact bytes an example's declaration must contain right now. */
export async function renderExampleDeclaration(example: string): Promise<string> {
  const { renderEnvVariables } = await import(`${scaffolder}/template/scripts/declaration.ts`);
  const { applicationEnv } = await import(
    `${scaffolder}/template/packages/config/src/variables.ts`
  );
  const { featureServerSchema } = await import(
    `${scaffolder}/examples/${example}/packages/config/src/features.ts`
  );

  const template: unknown = JSON.parse(
    await readFile(resolve(scaffolder, 'template/project.json'), 'utf8'),
  );
  const declared = typeof template === 'object' && template !== null ? template : {};
  const declaration = {
    ...declared,
    env: {
      variables: inDeclaredVersion(
        declared,
        renderEnvVariables(applicationEnv.extend(featureServerSchema)),
      ),
    },
  };
  return `${JSON.stringify(declaration, undefined, 2)}\n`;
}

/**
 * The variables in the form of the version the template declares.
 *
 * The template moves to a new declaration version in its own train, after the
 * framework that writes it is published; until then the framework in this tree
 * states secrecy a version 1 declaration has no field for, and the example
 * keeps the template's version. A shape version 1 cannot state is refused, not
 * dropped.
 */
function inDeclaredVersion(template: object, variables: unknown): unknown {
  if (Reflect.get(template, 'schemaVersion') !== 1 || !Array.isArray(variables)) {
    return variables;
  }
  return variables.map((variable: unknown) => {
    if (typeof variable !== 'object' || variable === null) return variable;
    if (Reflect.get(variable, 'shape') === 'number') {
      throw new Error(
        `${String(Reflect.get(variable, 'name'))} has the shape "number", which a version 1 declaration cannot state`,
      );
    }
    return Object.fromEntries(Object.entries(variable).filter(([key]) => key !== 'secret'));
  });
}

if (import.meta.main) {
  for (const example of EXAMPLES) {
    const file = declarationPath(example);
    const rendered = await renderExampleDeclaration(example);
    const previous = await readFile(file, 'utf8').catch((error: unknown) => {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
        return undefined;
      throw error;
    });
    if (previous !== rendered) {
      await writeFile(file, rendered).catch((cause: unknown) => {
        throw new Error(`Declaration write refused: ${file}`, { cause });
      });
      console.log(`Wrote ${file}`);
    }
  }
}
