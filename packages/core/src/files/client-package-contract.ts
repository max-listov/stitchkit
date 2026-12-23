/**
 * What `buildClientPackage` is asked for, what it returns and how it refuses.
 */
import { z } from 'zod';
import type { ForbiddenModule } from './client-build';

/**
 * Descriptive `package.json` fields of the client package. Any other field is
 * written as given, except the ones the build derives itself — see
 * `CLIENT_PACKAGE_OWNED_FIELDS`.
 */
export const ClientPackageManifestSchema = z.looseObject({
  description: z.string().optional(),
  license: z.string().optional(),
  repository: z
    .union([
      z.string(),
      z.object({ type: z.string(), url: z.string(), directory: z.string().optional() }),
    ])
    .optional(),
  homepage: z.string().optional(),
  keywords: z.array(z.string()).readonly().optional(),
  author: z
    .union([
      z.string(),
      z.object({
        name: z.string(),
        email: z.string().optional(),
        url: z.string().optional(),
      }),
    ])
    .optional(),
});

/** Descriptive `package.json` fields of the client package: description, license, repository and the like. */
export type ClientPackageManifest = z.input<typeof ClientPackageManifestSchema>;

/**
 * Manifest fields the build writes from its own options and results. One of
 * them in `manifest` would be a second, unproven statement of the same fact.
 */
export const CLIENT_PACKAGE_OWNED_FIELDS: readonly string[] = [
  'name',
  'version',
  'type',
  'main',
  'module',
  'types',
  'typings',
  'exports',
  'files',
  'dependencies',
  'peerDependencies',
  'bundleDependencies',
  'bundledDependencies',
];

/** What `buildClientPackage` builds, keeps external, refuses and proves. */
export interface ClientPackageOptions {
  /** The package name, bare or scoped. */
  name: string;
  version: string;
  /**
   * Package subpath → source module (`.ts` or `.tsx`). All of them are built
   * in one pass, so a module two entries import exists once in the package.
   */
  entries: Readonly<Record<'.' | `./${string}`, string>>;
  /**
   * The project tsconfig the declarations are emitted with. Its directory is
   * the root every entry lies under and the place peers are resolved from.
   */
  tsconfig: string;
  /** Packages the consumer provides: kept out of the output, written as `peerDependencies`. */
  peerDependencies?: Readonly<Record<string, string>>;
  /** Packages installed with the client: kept out of the output, written as `dependencies`. */
  dependencies?: Readonly<Record<string, string>>;
  /**
   * Modules the client must not reach, bundled or external. A bare or scoped
   * name or subpath (`'chalk'`, `'@scope/name'`, `'stitchkit/server'`) is
   * matched by the import specifier in JS and declarations, and by its installed JS path. A
   * string with a slash that names no import is a fragment of the project's own
   * source path (`'src/terminal/'`); a `RegExp` is tested against each bundled
   * module's absolute path. With proof.browserEntries the same JS rules
   * also cover each selected installed bundle, including code from peers.
   */
  forbiddenModules?: readonly ForbiddenModule[];
  /**
   * The runtime the package is built for. `node` (default) is proven by
   * importing it in Node and in Bun, `bun` in Bun; `browser` is built for
   * browsers and imported in Bun.
   */
  runtime?: 'node' | 'bun' | 'browser';
  /** Directory the proven `<name>-<version>.tgz` is written to. */
  outDir: string;
  /** Further `package.json` fields; a field the build owns is refused. */
  manifest?: ClientPackageManifest;
  /** Extra files of the package: path inside the package → source file. */
  files?: Readonly<Record<string, string>>;
  /**
   * Files a consumer imports by subpath, written to `exports` beside the
   * entries: `'./package.json'` is the archive's own manifest, any other names
   * a path in `files` (`'./native-stream.json'` for `files['native-stream.json']`).
   * The proof resolves each by the package name in every runtime, imports a
   * `.json` file with `with { type: 'json' }` and typechecks that import.
   */
  exportedFiles?: readonly `./${string}`[];
  /**
   * Modules the bundle takes as other contents: source file → the contents it
   * is built from instead, in that file's own format (`.json`, `.ts`, `.tsx`,
   * `.js`, `.jsx`). A key is resolved like an entry and replaces every import
   * that reaches that file, so `{ 'package.json': JSON.stringify({ version }) }`
   * ships one field of the project manifest instead of its scripts. A
   * replacement no bundled module imports is refused. Declarations are still
   * emitted from the files themselves.
   */
  replaceModules?: Readonly<Record<string, string>>;
  /** What the installed archive must additionally satisfy. */
  proof?: {
    /**
     * Consumer source files typechecked against the installed package under
     * both module resolutions. Each imports the package by name and nothing
     * relative.
     */
    typecheck?: readonly string[];
    /** Nonempty selection of entries to bundle by package name for browsers and load in Node's vm. */
    browserEntries?: readonly ('.' | `./${string}`)[];
    /** Per subpath: names the installed package must export. */
    exports?: Readonly<Record<string, readonly string[]>>;
    /** Names that more than one subpath exports as deliberately different values. */
    distinctExports?: readonly string[];
    /**
     * Type packages the consumer typecheck installs and loads, e.g.
     * `'@types/node'` for a client whose declarations name Node types.
     */
    types?: readonly string[];
    /**
     * Distinct declared peer or dependency names whose installed strict SemVer 2.0.0 prerelease is
     * checked by its `major.minor.patch` base release against the declared range when that range
     * has no prerelease comparator on the same `major.minor.patch` tuple. Unlike `browserEntries`,
     * an empty array is accepted and relaxes nothing; unknown names, duplicates, non-strings and
     * non-arrays throw a `TypeError` before any tool runs or any previous archive is removed, and
     * the list is snapshotted on entry. Base-release matching differs from `node-semver`
     * `{ includePrerelease: true }`: `0.145.2-dev.1` satisfies `^0.145.2`, `~0.145.2`, `0.145.2`
     * and `>=0.145.2`, while `0.146.0-dev.1` fails `<0.146.0` and `^0.145.0`, and `0.145.2-dev.1`
     * fails `<0.145.2`. Range evaluation delegates to `Bun.semver.satisfies`; non-semver specifiers
     * without a prerelease comparator on the same tuple behave the same as for stable versions,
     * while a comparator targeting that tuple disables the base-release fallback. `proof.externals`
     * still records the actual installed prerelease version.
     */
    allowPrerelease?: readonly string[];
  };
  /**
   * The tools the build runs. `bun` and `node` default to the ones on `PATH`,
   * `tsc` to the compiler of the `typescript` package resolved from the
   * tsconfig's directory, run by the runtime that runs the build.
   */
  executables?: { bun?: string; node?: string; tsc?: string };
  /** Deadline of each build, pack, install and proof step. Default 120 000 ms. */
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** A proven client package: the archive, what is in it and what the proof ran. */
export interface ClientPackage {
  /** Absolute path of the archive. */
  tarball: string;
  /** Lowercase hex SHA-256 of the archive. */
  sha256: string;
  bytes: number;
  /** Every packed file — its path inside the package, SHA-256 and size — as installed from the archive. */
  files: readonly { path: string; sha256: string; bytes: number }[];
  /** Absolute path of every source module bundled into the package. */
  modules: readonly string[];
  /** Per subpath: the names the installed package exports at runtime; a `.json` file exports `default`. */
  exports: Readonly<Record<string, readonly string[]>>;
  /** Names more than one subpath exports, each proven to be one value across them. */
  sharedExports: readonly string[];
  proof: {
    /** The runtimes that imported every subpath of the installed package. */
    runtimes: readonly ('node' | 'bun')[];
    /** Only when requested: installed entries bundled with Bun and executed without Node globals. */
    browser?: {
      entries: readonly string[];
      target: 'browser';
      execution: 'node:vm';
    };
    /** The module resolutions a strict consumer typechecked under. */
    resolutions: readonly ('bundler' | 'NodeNext')[];
    /** Version of the compiler that emitted the declarations and ran the typecheck. */
    typescript: string;
    /** Each peer and dependency the proof installed → its version. */
    externals: Readonly<Record<string, string>>;
    /** Each of `exportedFiles`, resolved by the package name to the packed file in every runtime. */
    exportedFiles: readonly string[];
  };
}

/** Every reason `buildClientPackage` refuses with. */
export const ClientPackageRefusalSchema = z.enum([
  /** Bundling the package or a selected browser import failed. */
  'build',
  /** A module in `replaceModules` is imported by no bundled module. */
  'replacement-unused',
  /** The compiler reported an error while emitting declarations. */
  'declarations',
  /** A declaration names a relative module that has no declaration in the package. */
  'declaration-unresolved',
  /** A declaration names a package that is neither a peer nor a dependency. */
  'declaration-dependency',
  /** Code of a peer or dependency ended up inside the package. */
  'bundled-peer',
  /** `manifest` carries a field the build writes itself. */
  'manifest-owned-field',
  /** Packing, installing or importing the archive failed, or a peer is missing. */
  'install',
  /** The installed version of a peer or dependency is outside its declared range. */
  'peer-range',
  /** The installed package lacks a name `proof.exports` requires. */
  'missing-export',
  /** A name exported by several subpaths is a different value in each. */
  'shared-export-split',
  /** A strict consumer did not typecheck against the installed package. */
  'typecheck',
]);

/** The refusal of a client package; switch on `reason`, never on the message. */
export class ClientPackageError extends Error {
  constructor(
    /** Why the build refused: one of the reasons in the list above. */
    readonly reason: z.infer<typeof ClientPackageRefusalSchema>,
    message: string,
    /** What the refusal is about: the file, specifier, package or names, and a tool's output. */
    readonly details: Readonly<Record<string, unknown>> = {},
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'ClientPackageError';
  }
}
