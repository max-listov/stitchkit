/**
 * A typed client as an npm package: several entries, one module graph.
 *
 * A client published to a registry is not a file a consumer copies. It has
 * subpaths, and a schema or an error class two of them export must be one
 * object, or `instanceof` and branded schemas disagree between the halves of
 * one package — which is what two separate builds of two entries produce. It
 * has declarations, which every consumer resolves again under its own module
 * resolution. And its peers stay the consumer's: a second copy of the contract
 * layer inside the client is the same split one level down.
 *
 * So all entries are built in one pass with the peers left outside, the
 * declarations are emitted for that graph and made resolvable, and the packed
 * archive is installed into an empty directory and used there before it is
 * returned (`client-package-proof.ts`). Publishing it is the caller's release.
 */
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import {
  dirname,
  extname,
  isAbsolute,
  join,
  normalize,
  relative,
  resolve,
} from 'node:path';
import { writeFileAtomic } from '../internal/atomic-file';
import { isBunVirtualEntry, packageSelfEntry } from '../process/package-entry';
import {
  type ClientBuildGraph,
  type ClientBuildStep,
  type ClientToolCommand,
  refuseForbiddenModules,
  runClientTool,
} from './client-build';
import {
  emitClientDeclarations,
  normalizeClientDeclarations,
} from './client-declarations';
import { planBrowserEntries } from './client-package-browser';
import { bundleClientPackage, REPLACEMENT_LOADERS } from './client-package-bundle';
import {
  CLIENT_PACKAGE_OWNED_FIELDS,
  type ClientPackage,
  ClientPackageError,
  ClientPackageManifestSchema,
  type ClientPackageOptions,
} from './client-package-contract';
import {
  type ExternalPackage,
  proveClientPackage,
  resolveExternalPackage,
} from './client-package-proof';
import { planAllowPrerelease } from './client-package-ranges';

const PACKAGE_NAME = /^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/;
const NON_REGISTRY_SPECIFIER =
  /^(?:file:|link:|portal:|workspace:|\.{1,2}(?:\/|\\)|\/|[A-Za-z]:\\)|\.(?:tgz|tar\.gz)$/i;

function assertRegistrySpecifiers(
  field: 'peerDependencies' | 'dependencies',
  specs: Readonly<Record<string, string>> | undefined,
  root: string,
): void {
  for (const [name, rawSpec] of Object.entries(specs ?? {})) {
    const spec = rawSpec.trim();
    if (spec.length === 0 || NON_REGISTRY_SPECIFIER.test(spec)) {
      throw new TypeError(
        `Client package ${field} "${name}" has non-registry specifier ${JSON.stringify(rawSpec)}; ` +
          `declare a semver range (e.g. "^1.0.0") — the build already resolves and proves "${name}" against the version installed under ${root}`,
      );
    }
  }
}

/** What is built and proven, wherever the archive goes. */
type ClientPackageSource = Omit<ClientPackageOptions, 'outDir'>;
type CheckedClientPackage = Omit<ClientPackage, 'tarball'>;

/** What the options resolve to before anything runs. */
interface ClientPackagePlan {
  /** The tsconfig's directory: the build root. */
  root: string;
  tsconfig: string;
  /** Package subpath → absolute entry module. */
  entries: ReadonlyMap<string, string>;
  /** Names of every peer and dependency. */
  external: readonly string[];
  manifest: Readonly<Record<string, unknown>>;
  /** Path inside the package → absolute source file. */
  files: ReadonlyMap<string, string>;
  /** Exported subpath → the packed file it names, `./`-relative. */
  exportedFiles: ReadonlyMap<string, string>;
  /** Absolute path of a replaced module → its contents. */
  replacements: ReadonlyMap<string, string>;
  /** Snapshot of declared externals whose strict prerelease may match by base release. */
  allowPrerelease: ReadonlySet<string>;
  /** File name of the archive. */
  archive: string;
}

/** Refuse malformed options before any tool runs; a caller's mistake is a `TypeError`. */
function plan(options: ClientPackageSource): ClientPackagePlan {
  if (!PACKAGE_NAME.test(options.name)) {
    throw new TypeError(
      `Client package name ${JSON.stringify(options.name)} is not a package name`,
    );
  }
  const tsconfig = resolve(options.tsconfig);
  const root = dirname(tsconfig);
  const entries = new Map<string, string>();
  for (const [subpath, source] of Object.entries(options.entries)) {
    const entry = resolve(source);
    const inside = relative(root, entry);
    if (subpath !== '.' && !/^\.\/[^/]/.test(subpath)) {
      throw new TypeError(
        `Client package entry ${JSON.stringify(subpath)} is not "." or "./name"`,
      );
    }
    if (inside.startsWith('..') || isAbsolute(inside) || !/\.tsx?$/.test(entry)) {
      throw new TypeError(
        `Client package entry ${source} must be a .ts or .tsx module under ${root}, the tsconfig's directory`,
      );
    }
    if ([...entries.values()].includes(entry)) {
      throw new TypeError(`Client package entry ${source} is listed under two subpaths`);
    }
    entries.set(subpath, entry);
  }
  if (entries.size === 0) throw new TypeError('Client package has no entries');
  const peers = Object.keys(options.peerDependencies ?? {});
  const dependencies = Object.keys(options.dependencies ?? {});
  assertRegistrySpecifiers('peerDependencies', options.peerDependencies, root);
  assertRegistrySpecifiers('dependencies', options.dependencies, root);
  const both = peers.find((name) => dependencies.includes(name));
  if (both !== undefined) {
    throw new TypeError(`Client package lists "${both}" as both a peer and a dependency`);
  }
  const manifest = ClientPackageManifestSchema.parse(options.manifest ?? {});
  const owned = Object.keys(manifest).find((field) =>
    CLIENT_PACKAGE_OWNED_FIELDS.includes(field),
  );
  if (owned !== undefined) {
    throw new ClientPackageError(
      'manifest-owned-field',
      `Client package manifest sets "${owned}", which the build writes itself`,
      { field: owned },
    );
  }
  const files = new Map<string, string>();
  for (const [target, source] of Object.entries(options.files ?? {})) {
    const path = normalize(target).replaceAll('\\', '/');
    if (
      isAbsolute(path) ||
      path.startsWith('..') ||
      path === 'package.json' ||
      /^dist(\/|$)/.test(path)
    ) {
      throw new TypeError(
        `Client package file ${JSON.stringify(target)} must be a path inside the package, outside dist/`,
      );
    }
    files.set(path, resolve(source));
  }
  const external = [...peers, ...dependencies];
  const allowPrerelease = planAllowPrerelease(
    options.proof?.allowPrerelease,
    new Set(external),
  );
  return {
    root,
    tsconfig,
    entries,
    external,
    manifest,
    files,
    exportedFiles: planExportedFiles(options, entries, files),
    replacements: planReplacements(options),
    allowPrerelease,
    archive: `${options.name.replace(/^@/, '').replaceAll('/', '-')}-${options.version}.tgz`,
  };
}

/** Each exported file subpath → the packed file it names; a subpath is one thing. */
function planExportedFiles(
  options: ClientPackageSource,
  entries: ReadonlyMap<string, string>,
  files: ReadonlyMap<string, string>,
): Map<string, string> {
  const exported = new Map<string, string>();
  for (const subpath of options.exportedFiles ?? []) {
    const path = normalize(subpath.slice(2)).replaceAll('\\', '/');
    if (!subpath.startsWith('./') || (path !== 'package.json' && !files.has(path))) {
      throw new TypeError(
        `Client package exported file ${JSON.stringify(subpath)} is neither "./package.json" nor "./" and a path in files`,
      );
    }
    if (entries.has(subpath) || exported.has(subpath)) {
      throw new TypeError(
        `Client package subpath ${JSON.stringify(subpath)} is exported twice`,
      );
    }
    exported.set(subpath, `./${path}`);
  }
  return exported;
}

/** Each replaced module, by its absolute path → its contents. */
function planReplacements(options: ClientPackageSource): Map<string, string> {
  const replacements = new Map<string, string>();
  for (const [module, contents] of Object.entries(options.replaceModules ?? {})) {
    const path = resolve(module);
    if (!existsSync(path) || REPLACEMENT_LOADERS[extname(path)] === undefined) {
      throw new TypeError(
        `Client package replaces ${module}, which is not an existing ${Object.keys(REPLACEMENT_LOADERS).join(', ')} file`,
      );
    }
    replacements.set(path, contents);
  }
  return replacements;
}

/**
 * Refuse a graph that holds code of a peer or dependency. Leaving a package
 * external covers the imports that name it; an import that reaches into its
 * directory by path — a workspace neighbour — bundles it all the same.
 */
async function refuseBundledExternals(
  graph: ClientBuildGraph,
  externals: ReadonlyMap<string, ExternalPackage>,
): Promise<void> {
  for (const module of graph.modules.keys()) {
    const real = await realpath(module);
    for (const [name, external] of externals) {
      if (!real.startsWith(`${external.directory}/`)) continue;
      throw new ClientPackageError(
        'bundled-peer',
        `Client package bundles ${module}, which is code of "${name}"; import it by the package name`,
        { package: name, module },
      );
    }
  }
}

/** Write the manifest and the extra files beside the built `dist/`. */
async function stage(
  options: ClientPackageSource,
  planned: ClientPackagePlan,
  graph: ClientBuildGraph,
  staged: string,
): Promise<void> {
  const exported: Record<string, { types: string; import: string } | string> = {};
  for (const [subpath, entry] of planned.entries) {
    const output = graph.entryOutputs.get(entry);
    const types = output?.replace(/\.js$/, '.d.ts');
    if (
      output === undefined ||
      types === undefined ||
      !existsSync(join(staged, 'dist', types))
    ) {
      throw new ClientPackageError(
        'declarations',
        `Client package entry ${entry} has no built module with a declaration beside it`,
        { entry, subpath },
      );
    }
    exported[subpath] = { types: `./dist/${types}`, import: `./dist/${output}` };
  }
  for (const [subpath, path] of planned.exportedFiles) exported[subpath] = path;
  for (const [target, source] of planned.files) {
    await mkdir(dirname(join(staged, target)), { recursive: true });
    await copyFile(source, join(staged, target));
  }
  const present = (record: Readonly<Record<string, string>> | undefined) =>
    record !== undefined && Object.keys(record).length > 0 ? record : undefined;
  await writeFile(
    join(staged, 'package.json'),
    `${JSON.stringify(
      {
        name: options.name,
        version: options.version,
        ...planned.manifest,
        type: 'module',
        exports: exported,
        files: ['dist', ...planned.files.keys()],
        peerDependencies: present(options.peerDependencies),
        dependencies: present(options.dependencies),
      },
      null,
      2,
    )}\n`,
  );
}

/**
 * Resolve the TypeScript compiler invocation for a client package build.
 *
 * When the caller passes an explicit `tsc` executable, it runs directly without altering its
 * environment or resolving `typescript` from `node_modules`. Otherwise the project's installed
 * `typescript` script runs under the host runtime (`process.execPath`), which needs neither a
 * shebang nor a second runtime on `PATH`; inside a `bun build --compile` executable, `BUN_BE_BUN=1`
 * tells the runtime to execute `tsc` instead of re-entering the compiled application entrypoint.
 */
export async function resolveClientTscCommand(input: {
  readonly root: string;
  readonly explicitTsc?: string;
  readonly execPath?: string;
  readonly moduleUrl?: string;
  readonly bunMain?: string | undefined;
}): Promise<ClientToolCommand> {
  if (input.explicitTsc !== undefined) {
    return { executable: input.explicitTsc };
  }
  const typescript = await resolveExternalPackage(input.root, 'typescript');
  const selfEntry = packageSelfEntry(
    input.moduleUrl ?? import.meta.url,
    Object.hasOwn(input, 'bunMain') ? { bunMain: input.bunMain } : undefined,
  );
  const compiled = isBunVirtualEntry(selfEntry);
  return {
    executable: input.execPath ?? process.execPath,
    args: [join(typescript.directory, 'bin', 'tsc')],
    ...(compiled && { env: { BUN_BE_BUN: '1' } }),
  };
}

/**
 * Build a typed client as an npm package and prove the packed archive.
 *
 * Every entry is built in one pass over one module graph, with peers and
 * dependencies left outside; declarations are emitted for that graph and
 * rewritten to resolve under both Bundler and NodeNext resolution; the archive
 * is then installed into an empty directory beside its peers, every subpath is
 * imported in each runtime, a name several subpaths export is checked to be one
 * value, and a strict consumer is typechecked under both resolutions.
 *
 * A refusal is a `ClientPackageError` with a `reason`, or a
 * `ForbiddenModuleError`. The archive appears at the output path whole, once it
 * is proven. None is left there when the build or the proof refuses: one from an
 * earlier build is removed first.
 */
export async function buildClientPackage(
  options: ClientPackageOptions,
): Promise<ClientPackage> {
  const planned = plan(options);
  const tarball = join(resolve(options.outDir), planned.archive);
  await rm(tarball, { force: true });
  const { archive, mode, checked } = await proveSource(options, planned);
  await mkdir(dirname(tarball), { recursive: true });
  await writeFileAtomic(tarball, archive, { mode });
  return { tarball, ...checked };
}

/**
 * Do all that `buildClientPackage` does and leave no archive: for the checks of a
 * project, which ask whether its client can be published.
 */
export async function checkClientPackage(
  options: Omit<ClientPackageOptions, 'outDir'>,
): Promise<Omit<ClientPackage, 'tarball'>> {
  return (await proveSource(options, plan(options))).checked;
}

/** Build, pack and prove the package in a folder of its own. */
async function proveSource(
  options: ClientPackageSource,
  planned: ClientPackagePlan,
): Promise<{ archive: Buffer; mode: number; checked: CheckedClientPackage }> {
  const step: ClientBuildStep = {
    timeoutMs: options.timeoutMs ?? 120_000,
    signal: options.signal,
  };
  const bun = options.executables?.bun ?? 'bun';
  const work = await mkdtemp(join(tmpdir(), 'stitchkit-client-package-'));
  const tarball = join(work, planned.archive);
  try {
    const browserEntries = planBrowserEntries(
      options.proof?.browserEntries,
      planned.entries,
    );
    const externals = new Map<string, ExternalPackage>();
    for (const name of planned.external) {
      externals.set(name, await resolveExternalPackage(planned.root, name));
    }
    // The project's compiler is a script: the runtime running this build runs it too, so the
    // default needs neither a shebang nor a second runtime on `PATH`. Inside a compiled Bun
    // executable, `resolveClientTscCommand` sets `BUN_BE_BUN=1` so `process.execPath` runs
    // `tsc` instead of re-entering the compiled application entrypoint.
    const tsc = await resolveClientTscCommand({
      root: planned.root,
      explicitTsc: options.executables?.tsc,
    });
    const staged = join(work, 'package');
    const graph = await bundleClientPackage({
      step,
      bun,
      root: planned.root,
      tsconfig: planned.tsconfig,
      entries: [...planned.entries.values()],
      external: planned.external,
      runtime: options.runtime ?? 'node',
      replacements: planned.replacements,
      work,
      outdir: join(staged, 'dist'),
    });
    refuseForbiddenModules(graph, options.forbiddenModules ?? []);
    await refuseBundledExternals(graph, externals);

    await emitClientDeclarations({
      step,
      tsc,
      tsconfig: planned.tsconfig,
      entries: [...planned.entries.values()],
      work,
      outDir: join(staged, 'dist'),
    });
    await stage(options, planned, graph, staged);
    normalizeClientDeclarations(staged, {
      packages: new Set(planned.external),
      forbidden: options.forbiddenModules ?? [],
      runtime: options.runtime ?? 'node',
    });

    const packed = await runClientTool(
      step,
      bun,
      ['pm', 'pack', '--filename', tarball, '--ignore-scripts', '--quiet'],
      staged,
    );
    if (!packed.ok) {
      throw new ClientPackageError(
        'install',
        `Client package pack failed (exit ${packed.exit}): ${packed.output}`,
        { output: packed.output },
      );
    }
    const consumer = join(work, 'consumer');
    await mkdir(consumer);
    const proven = await proveClientPackage({
      options,
      step,
      tools: { bun, node: options.executables?.node ?? 'node', tsc },
      consumer,
      staged,
      tarball,
      externals,
      root: planned.root,
      exportedFiles: planned.exportedFiles,
      allowPrerelease: planned.allowPrerelease,
      browserEntries,
    });
    const archive = await readFile(tarball);
    return {
      archive,
      mode: (await stat(tarball)).mode & 0o777,
      checked: {
        sha256: createHash('sha256').update(archive).digest('hex'),
        bytes: archive.byteLength,
        modules: [...graph.modules.keys()].sort(),
        ...proven,
      },
    };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
