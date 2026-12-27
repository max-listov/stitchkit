/**
 * Render what each layer of the starter adds to the project declaration.
 *
 * A project is the clean template, a database, perhaps an example or parts, laid over each other. Its
 * declaration is the template's with the variables of those layers. A layer keeps them in
 * `project.json.merge`, and this script writes that list from the layer's own definition
 * (`packages/config/src/database.ts`, `features.ts` or the module of a part): kept by hand it would drift the moment a
 * variable changes, and only the packed lane would notice, minutes into a run. What else a layer
 * declares there, such as migrations, is authored and stays.
 *
 * The derivation is the TEMPLATE's, `renderEnvVariables` in its `scripts/declaration.ts`: one rule
 * for what a variable's shape is, wherever the question is asked.
 */
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  DatabaseSchema,
  ExampleSchema,
  PartSchema,
} from '../packages/create-stitchkit/src/options';
import { mergeJson } from '../packages/create-stitchkit/src/overlay';

const scaffolder = resolve(import.meta.dir, '../packages/create-stitchkit');

/** The module of a layer that defines variables, and the export that holds them. */
const DEFINITIONS = [
  { module: 'packages/config/src/database.ts', name: 'databaseVariables' },
  { module: 'packages/config/src/features.ts', name: 'featureServerSchema' },
  { module: 'packages/config/src/owner.ts', name: 'ownerVariables' },
  { module: 'packages/config/src/inquiries.ts', name: 'inquiryVariables' },
];

/** The layers that define variables of their own. */
export const LAYERS = [
  ...DatabaseSchema.options.map((name) => `databases/${name}`),
  ...ExampleSchema.options.map((name) => `examples/${name}`),
  ...PartSchema.options.map((name) => `parts/${name}`),
].filter((layer) =>
  DEFINITIONS.some(({ module }) => existsSync(resolve(scaffolder, layer, module))),
);

export function declarationPath(layer: string): string {
  return resolve(scaffolder, layer, 'project.json.merge');
}

/** The exact bytes a layer's part of the declaration must contain right now. */
export async function renderLayerDeclaration(layer: string): Promise<string> {
  // biome-ignore lint/plugin/no-unapproved-dynamic-import: the scaffolder's sources sit beside this script only in a checkout, and a copy of it runs in a test.
  const { renderEnvVariables } = await import(
    `${scaffolder}/template/scripts/declaration.ts`
  );
  // The copy of the framework the layer itself imports: the mark of a secret belongs to it.
  // biome-ignore lint/plugin/no-unapproved-dynamic-import: resolved from the scaffolder, whose copy of the framework this script does not see.
  const { defineEnv } = await import(Bun.resolveSync('stitchkit/env', scaffolder));
  let own = {};
  for (const { module, name } of DEFINITIONS) {
    const path = resolve(scaffolder, layer, module);
    if (!existsSync(path)) continue;
    // biome-ignore lint/plugin/no-unapproved-dynamic-import: the layer names its module.
    own = { ...own, ...(await import(path))[name] };
  }
  const variables = renderEnvVariables(defineEnv(own));
  const authored = await readFile(declarationPath(layer), 'utf8').catch(
    (error: unknown) => {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
        return '{}';
      throw error;
    },
  );
  const { env: _written, ...rest } = JSON.parse(authored);
  return `${JSON.stringify(mergeJson(rest, { env: { variables } }), undefined, 2)}\n`;
}

if (import.meta.main) {
  for (const layer of LAYERS) {
    const file = declarationPath(layer);
    const rendered = await renderLayerDeclaration(layer);
    const previous = existsSync(file) ? await readFile(file, 'utf8') : undefined;
    if (previous !== rendered) {
      await writeFile(file, rendered).catch((cause: unknown) => {
        throw new Error(`Declaration write refused: ${file}`, { cause });
      });
      console.log(`Wrote ${file}`);
    }
  }
}
