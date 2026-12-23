import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  readClientBuildGraph,
  refuseForbiddenModules,
  runClientTool,
} from './client-build';
import { type ClientPackage, ClientPackageError } from './client-package-contract';
import type { ClientPackageProofInput } from './client-package-proof';

/** Snapshot the selection before the first tool runs. A data file is not a module entry. */
export function planBrowserEntries(
  selection: readonly string[] | undefined,
  entries: ReadonlyMap<string, string>,
): readonly string[] | undefined {
  if (selection === undefined) return;
  if (!Array.isArray(selection) || selection.length === 0)
    throw new TypeError('Client package proof.browserEntries must be a nonempty array');
  const selected = new Set<string>();
  for (const subpath of selection) {
    if (!entries.has(subpath) || selected.has(subpath))
      throw new TypeError(
        `Client package proof.browserEntries expects distinct declared entries, received ${JSON.stringify(subpath)}`,
      );
    selected.add(subpath);
  }
  return [...selected];
}

// A browser build alone can silently replace a server builtin (e.g. node:fs)
// with an empty module. Refuse it at resolution, including inside installed peers.
const BUNDLE = `import { isBuiltin } from 'node:module';
const result = await Bun.build({
  entrypoints: [process.argv[2]],
  target: 'browser',
  format: 'iife',
  metafile: true,
  throw: false,
  plugins: [{
    name: 'browser-imports',
    setup(build) {
      build.onResolve({ filter: /^[^./]/ }, ({path, importer}) => {
        if (isBuiltin(path) || path.startsWith('node:') || path.startsWith('bun:'))
          throw new Error('Server import ' + path + ' from ' + importer);
      });
    },
  }],
});
if (!result.success) {
  for (const log of result.logs) console.error(String(log));
  process.exit(1);
}
const bundle = result.outputs.find(output => output.kind === 'entry-point');
if (!bundle) throw new Error('No browser bundle');
await Bun.write(process.argv[4], JSON.stringify(result.metafile));
await Bun.write(process.argv[3], bundle);
`;

// One fresh realm per entry. Use real web APIs of the configured Node binary.
// This is an import check for trusted code, not a security sandbox or a DOM.
const EXECUTE = `import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
const realm = {
  URL, URLSearchParams, TextEncoder, TextDecoder, AbortController, AbortSignal,
  Headers, Request, Response, setTimeout, clearTimeout, queueMicrotask,
  structuredClone, crypto,
};
runInNewContext('delete globalThis.SharedArrayBuffer;\\n' + readFileSync(process.argv[2], 'utf8'), realm);
process.stdout.write(JSON.stringify(realm.entryExports));
`;

export async function proveBrowserEntries(
  input: ClientPackageProofInput,
  selected: readonly string[],
  names: ClientPackage['exports'],
): Promise<NonNullable<ClientPackage['proof']['browser']>> {
  const { consumer, tools, step } = input;
  await writeFile(join(consumer, 'bundle.mjs'), BUNDLE);
  await writeFile(join(consumer, 'execute.mjs'), EXECUTE);
  const entries: string[] = [];
  for (const subpath of selected) {
    const specifier = input.options.name + subpath.slice(1);
    const entry = `browser-${entries.length}.mjs`;
    const bundle = `browser-${entries.length}.js`;
    const metafile = `browser-${entries.length}.json`;
    await writeFile(
      join(consumer, entry),
      `import * as entry from ${JSON.stringify(specifier)};\nglobalThis.entryExports = Object.keys(entry).sort();\n`,
    );
    const built = await runClientTool(
      step,
      tools.bun,
      ['bundle.mjs', entry, bundle, metafile],
      consumer,
    );
    if (!built.ok) {
      throw new ClientPackageError(
        'build',
        `Browser bundle for ${specifier} failed: ${built.output}`,
        { stage: 'browser-bundle', subpath, output: built.output },
      );
    }
    const forbidden = input.options.forbiddenModules;
    if (forbidden?.length) {
      const graph = await readClientBuildGraph(join(consumer, metafile), consumer);
      const probe = join(consumer, entry).replaceAll('\\', '/');
      if (!graph.modules.has(probe) || !graph.entryOutputs.has(probe))
        throw new ClientPackageError('build', `Missing browser graph for ${specifier}`, {
          stage: 'browser-bundle',
          subpath,
        });
      refuseForbiddenModules(graph, forbidden, { subpath, probe });
    }
    const ran = await runClientTool(step, tools.node, ['execute.mjs', bundle], consumer);
    if (!ran.ok || ran.stdout !== JSON.stringify(names[subpath])) {
      throw new ClientPackageError(
        'install',
        `Browser import of ${specifier} failed: ${ran.ok ? 'expected the installed exports' : ran.output}`,
        {
          stage: 'browser-execution',
          subpath,
          output: ran.output,
          expected: names[subpath],
        },
      );
    }
    entries.push(subpath);
  }
  return { entries, target: 'browser', execution: 'node:vm' };
}
