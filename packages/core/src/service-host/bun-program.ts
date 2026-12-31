/** One file from a Bun program that runs only its own code. */
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { abortReason } from '../internal/abort-race';
import { ownAccountHome } from '../internal/account-home';
import { compileWithBun } from '../internal/bun-compile';
import { assertTimerMs, withSignalDeadline } from '../internal/deadline';
import { BunProgramError } from './bun-program-error';
import {
  nativePlugins,
  type PartSigning,
  signedAddons,
  stageFiles,
} from './bun-program-parts';
import { resolveSigningIdentity, signBundle } from './macos/codesign';
import {
  type VerifiedCodeObjectSignature,
  verifyDeveloperIdArtifact,
} from './macos/codesign-verify';
import { removeSignatureOfBun } from './macos/intel-program';
import { createDefaultMacosCommandRunner, type MacosCommandRunner } from './macos/runner';
import { guardFor, guardPathOf, placeGuard } from './program-guard';

/**
 * The entitlements of a program compiled by Bun: it makes machine code from JavaScript while it runs,
 * which the hardened runtime forbids otherwise.
 */
const BUN_ENTITLEMENTS = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>com.apple.security.cs.allow-jit</key>
  <true/>
  <key>com.apple.security.cs.allow-unsigned-executable-memory</key>
  <true/>
</dict>
</plist>
`;

/** The systems a service is built for. */
export type BunProgramTarget =
  | `bun-darwin-${'arm64' | 'x64'}`
  | `bun-linux-${'arm64' | 'x64'}${'' | '-musl'}`;

/**
 * A plugin of `Bun.build`, for example a `BunPlugin`. Its own type is that of Bun, which a project of
 * Node does not have.
 */
export interface BunProgramPlugin {
  readonly name: string;
  setup(build: never): void | Promise<void>;
}

/** Options for {@link buildBunProgram}. */
export interface BuildBunProgramOptions {
  /** Absolute path of the file the program starts with. */
  readonly entry: string;
  /** Absolute path of the program. */
  readonly outputPath: string;
  /**
   * The system it is for. Default: the one this runs on. Bun loads the runtime of another system once.
   * `-musl` is for a Linux without glibc, such as Alpine.
   */
  readonly target?: BunProgramTarget;
  /**
   * Constants written into the code: each value is an expression, for example `'"1.2.0"'`. `__dirname`
   * and `__filename` are the place of the program inside itself, as in `import.meta`. Bun alone writes
   * the directories of the machine that builds it there.
   */
  readonly define?: Readonly<Record<string, string>>;
  /** Packages left out, for example an optional one that is not installed. */
  readonly external?: readonly string[];
  /**
   * Files the program carries: the name each has in `Bun.embeddedFiles`, for example `parts.tar.gz` or
   * `views/index.html`, and the absolute path it is taken from. They are carried as they are, so
   * a `.ts` or `.json` file stays a file too. A name does not start with the name of the program.
   */
  readonly files?: Readonly<Record<string, string>>;
  /**
   * Makes the code smaller. `{ whitespace: true, syntax: true }` keeps the names of functions, which
   * an error names in its stack. Default `false`.
   */
  readonly minify?:
    | boolean
    | {
        readonly whitespace?: boolean;
        readonly syntax?: boolean;
        readonly identifiers?: boolean;
      };
  /**
   * Compiles the code to bytecode during the build, so a program with much code starts several times
   * faster. Its file grows. Default `false`.
   */
  readonly bytecode?: boolean;
  /**
   * Makes a part of its own of what an `import()` loads, and the program reads a part when it gets
   * there. A command that is called often then reads only its own code. Default `false`, because
   * modules can run in another order: one that two parts share may run before what stands above its
   * `import`. A module that needs another to run first imports that one itself.
   */
  readonly splitting?: boolean;
  /**
   * Puts the guard of `runNativeCommand({ ownerLoss: 'terminate' })` beside the program, as `<outputPath>-guard`.
   * It is a native file of some 70 KB; without it every such command starts the whole program once more.
   * Release both files. `installProgram`, `installMacosProgram` and `processes` of a service take it along.
   * Default `false`: the program stays the only file.
   */
  readonly guard?: boolean;
  /**
   * Plugins of the program, for example one that makes a module during the build. Those of StitchKit
   * go first, so an addon that is a file is signed whoever asks for it. They run in this process, and
   * the compiler in another one: `onBeforeParse`, whose code is native, is refused.
   */
  readonly plugins?: readonly BunProgramPlugin[];
  /**
   * For a Mac: signs the program with the hardened runtime. Without it
   * a program for Apple silicon has the signature that Bun makes for this Mac, one for Intel has none, and neither the
   * launcher of a service nor `installMacosProgram` takes it.
   */
  readonly signing?: {
    /**
     * What it is signed as, for example `com.example.home.program`. Never the identifier of an app:
     * whoever starts the program must not get the rights of that app.
     */
    readonly identifier: string;
    /** A Developer ID identity. Default: the one in the keychain; several are a refusal. */
    readonly identity?: string;
    /**
     * Absolute path of its entitlements. Default: the two a program compiled by Bun needs. Never add
     * `com.apple.security.cs.disable-library-validation`: Bun loads an addon from the folder for
     * temporary files, where any program of the account can replace it, and only this check of macOS
     * refuses the replacement.
     */
    readonly entitlementsPath?: string;
    /** Apple's timestamp, required for notarisation. Default `true`; needs the network. */
    readonly timestamp?: boolean;
    /**
     * Absolute path of the directory for caches: the signed addons stay in `stitchkit/signed-addons`
     * there. Default: `~/.cache`.
     */
    readonly cachesDir?: string;
  };
  readonly runner?: MacosCommandRunner;
  /** Stops the build, which then throws `CANCELLED`. A command that signs is let finish first. */
  readonly signal?: AbortSignal;
  /** The longest the whole build may take, then it throws `TIMEOUT`. Default: no limit. */
  readonly timeoutMs?: number;
}

/** What {@link buildBunProgram} made. */
export interface BuiltBunProgram {
  readonly path: string;
  /**
   * Absolute paths of the files it is made of, sorted: its code, that of every package in it and
   * `files`. They say whose licenses a release has to carry. Bun itself is not among them, and a
   * module that a plugin made is no file.
   */
  readonly inputs: readonly string[];
  /** Who signed it; `null` without `signing`. */
  readonly signature: { readonly teamIdentifier: string; readonly cdHash: string } | null;
  /** Absolute path of the guard beside it; `null` without `guard`. */
  readonly guard: string | null;
}

type Signing = NonNullable<BuildBunProgramOptions['signing']>;

async function sign(
  path: string,
  work: string,
  { identifier, timestamp, ...signing }: Signing,
  { identity, runner }: { identity: string; runner: MacosCommandRunner },
): Promise<VerifiedCodeObjectSignature> {
  let { entitlementsPath } = signing;
  if (entitlementsPath === undefined) {
    entitlementsPath = join(work, 'bun.entitlements');
    await writeFile(entitlementsPath, BUN_ENTITLEMENTS);
  }
  await signBundle({
    ...{ bundlePath: path, identifier, entitlementsPath, identity, runner },
    ...(timestamp !== undefined && { timestamp }),
  });
  return verifyDeveloperIdArtifact({
    ...{ targetPath: path, expectedIdentifier: identifier, runner },
    ...{ requireHardenedRuntime: true, deep: false },
  });
}

/** Runs `work` under the caller's signal and the limit, and says which of them ended it. */
async function stoppable<T>(
  { signal, timeoutMs }: Pick<BuildBunProgramOptions, 'signal' | 'timeoutMs'>,
  work: (stop: AbortSignal | undefined) => Promise<T>,
): Promise<T> {
  assertTimerMs('buildBunProgram timeoutMs', timeoutMs);
  const late = new BunProgramError(
    'TIMEOUT',
    `buildBunProgram: the build took longer than ${timeoutMs} ms`,
  );
  try {
    signal?.throwIfAborted();
    return timeoutMs === undefined
      ? await work(signal)
      : await withSignalDeadline(timeoutMs, signal, () => late, work);
  } catch (error) {
    if (error === late || !signal?.aborted) throw error;
    throw new BunProgramError('CANCELLED', 'buildBunProgram: the build was stopped', {
      cause: abortReason(signal),
    });
  }
}

/**
 * Compiles a program into one file that reads no `bunfig.toml`, `.env`, `tsconfig.json` or
 * `package.json` where it starts: a `bunfig.toml` there could load any file into it. It holds the
 * native addon of StitchKit and every file that its code starts with
 * `new Worker(new URL('./file.ts', import.meta.url))`. With `signing` every addon in it is signed like the program, because
 * macOS lets a signed program load nothing else. The same code built again is the same program, and
 * `installMacosProgram` answers `current` for it. A build that fails leaves the previous program, and
 * one that succeeds leaves nothing else beside it. Runs in Bun, and the program contains that Bun. The
 * compiler is a process of its own, so this one keeps its directory and `signal` ends it at once.
 */
export async function buildBunProgram(
  options: BuildBunProgramOptions,
): Promise<BuiltBunProgram> {
  return stoppable(options, (stop) => buildUntil(stop, options));
}

async function buildUntil(
  signal: AbortSignal | undefined,
  options: BuildBunProgramOptions,
): Promise<BuiltBunProgram> {
  const {
    entry,
    outputPath,
    target,
    define = {},
    external = [],
    files = {},
    minify = false,
    bytecode = false,
    splitting = false,
    guard = false,
    signing,
    runner = createDefaultMacosCommandRunner(),
  } = options;
  if (compileWithBun === undefined)
    throw new BunProgramError(
      'INVALID_CONFIG',
      'buildBunProgram: Bun compiles, run it there',
    );
  const { cachesDir = join(ownAccountHome(), '.cache') } = signing ?? {};
  for (const [what, path] of Object.entries({ entry, outputPath, cachesDir }))
    if (!path.startsWith('/'))
      throw new BunProgramError(
        'INVALID_CONFIG',
        `buildBunProgram: ${what} must be an absolute path, got ${path}`,
      );
  const isForMac = target
    ? target.startsWith('bun-darwin')
    : process.platform === 'darwin';
  if (signing && target && !isForMac)
    throw new BunProgramError(
      'INVALID_CONFIG',
      `buildBunProgram: signing is for a Mac, and the program is for ${target}`,
    );
  const architecture = target?.split('-')[2] ?? process.arch;
  const system = target?.split('-')[1] ?? process.platform;
  const shippedGuard = guard ? guardFor(system, architecture) : undefined;
  const native = isForMac
    ? nativePlugins(architecture)
    : { addons: new Map(), plugins: [] };
  // Before the build: without a certificate there is nothing to wait for.
  const signer = signing && {
    identity: await resolveSigningIdentity({ identity: signing.identity, runner }),
    runner,
  };
  await mkdir(dirname(outputPath), { recursive: true });
  const work = await mkdtemp(join(dirname(outputPath), '.build-'));
  try {
    const outfile = join(work, basename(outputPath));
    const { assets, sources } = await stageFiles(files, {
      directory: join(work, 'files'),
      program: basename(outputPath),
    });
    const parts: PartSigning | undefined = signing &&
      signer && {
        ...{ ...signing, ...signer, work },
        kept: join(cachesDir, 'stitchkit', 'signed-addons'),
      };
    // The first plugin that answers for a file wins, so the signed addon goes before the plain one.
    const plugins = [
      ...(parts ? [signedAddons({ ...parts, addons: native.addons })] : []),
      ...native.plugins,
      ...(options.plugins ?? []),
    ];
    const inside = '/$bunfs/root';
    const { problems, inputs } = await compileWithBun({
      ...{ entry, outfile, target, external, plugins, assets, signal },
      ...{ minify, bytecode, splitting },
      define: {
        __dirname: JSON.stringify(inside),
        __filename: JSON.stringify(`${inside}/${basename(outputPath)}`),
        ...define,
      },
    });
    if (problems !== undefined)
      throw new BunProgramError(
        'COMPILE_FAILED',
        `buildBunProgram: ${entry} did not compile: ${problems}`,
      );
    signal?.throwIfAborted();
    if (isForMac && architecture === 'x64') await removeSignatureOfBun(outfile);
    const signed = signing && signer && (await sign(outfile, work, signing, signer));
    signal?.throwIfAborted();
    if (shippedGuard) await placeGuard(shippedGuard, outfile, parts);
    await rename(outfile, outputPath);
    if (shippedGuard) await rename(guardPathOf(outfile), guardPathOf(outputPath));
    return {
      path: outputPath,
      inputs: [...new Set([...inputs, ...sources])].sort(),
      signature: signed
        ? { teamIdentifier: signed.teamIdentifier, cdHash: signed.cdHash }
        : null,
      guard: shippedGuard ? guardPathOf(outputPath) : null,
    };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
