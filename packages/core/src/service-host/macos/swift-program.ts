/** One program from Swift files: the main one of an app, or a tool that never becomes an app. */
import { copyFile, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { outputOf, runOrRefuse, XCRUN_PATH } from './app-command';
import { MacosAppError } from './app-error';
import { runInBuildQueue } from './build-queue';
import { createDefaultMacosCommandRunner, type MacosCommandRunner } from './runner';
import {
  compilerJobs,
  constantsOf,
  describeBuild,
  isSmallBuild,
  keepObjects,
  noteBuild,
  queuedCompilerJobs,
  SMALL_JOBS,
  withCompilerCache,
  writeChanged,
  writeFilesChanged,
} from './swift-cache';

export const COMPILE_TIMEOUT_MS = 10 * 60_000;
export const DEFAULT_MINIMUM_SYSTEM = '14.0';
const SYSTEM_VERSION = /^\d+(\.\d+){0,2}$/;
const MODULE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Swift names a file with an extension `Type+Part.swift`, and so does `generateSwiftSDK`. */
const SWIFT_FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._+-]*\.swift$/;

type Refuse = (message: string) => never;

/** A processor an app is built for, as the Swift compiler names it. */
export type MacosArchitecture = 'arm64' | 'x86_64';

/** The program compiled from Swift sources. */
export interface MacosSwiftProgram {
  readonly kind: 'swift';
  /** Absolute paths of the `.swift` files. */
  readonly sources: readonly string[];
  /** Sources made on the way, by file name: what `generateSwiftSDK` answers fits as it is. */
  readonly generated?: Readonly<Record<string, string>>;
  /** Default: the processor this build runs on. Two give one universal program. */
  readonly architectures?: readonly MacosArchitecture[];
  /**
   * `release` optimises the program as a whole and starts from nothing each time. `local` is for an
   * app of this Mac: it optimises each file by itself and compiles only what changed. `debug` does
   * the same without optimising. Default `release`.
   */
  readonly configuration?: 'release' | 'local' | 'debug';
  /** Further arguments of `swiftc`, for example `['-warnings-as-errors']`. */
  readonly flags?: readonly string[];
  /**
   * How long the compiler waits for its turn on a machine that has a queue for heavy runs. Default
   * two hours. When it ends, the build is refused with `BUILD_NOT_STARTED`.
   */
  readonly queueWaitMs?: number;
}

/** Where the compiler keeps what it made for the programs of a directory. */
export const compilerCacheIn = (directory: string) => join(directory, '.swift-cache');

function hostArchitecture(): MacosArchitecture {
  return process.arch === 'arm64' ? 'arm64' : 'x86_64';
}

export function assertSystemVersion(version: string | undefined, refuse: Refuse): void {
  if (!SYSTEM_VERSION.test(version ?? DEFAULT_MINIMUM_SYSTEM))
    refuse(`minimumSystemVersion is not a version: ${version}`);
}

export function assertSwiftProgram(
  program: Omit<MacosSwiftProgram, 'kind'>,
  moduleName: string,
  refuse: Refuse,
): void {
  if (!MODULE_NAME.test(moduleName))
    refuse(
      `the program's file name is also the Swift module, so it cannot be ${moduleName}`,
    );
  if (program.sources.length === 0 && Object.keys(program.generated ?? {}).length === 0)
    refuse('a Swift program needs at least one source');
  for (const path of program.sources)
    if (!path.startsWith('/'))
      refuse(`a Swift source must be an absolute path, got ${path}`);
  if (program.architectures?.length === 0) refuse('architectures must name at least one');
  if (program.queueWaitMs !== undefined && !(program.queueWaitMs > 0))
    refuse(`queueWaitMs must be more than 0, got ${program.queueWaitMs}`);
  for (const name of Object.keys(program.generated ?? {})) {
    if (!SWIFT_FILE_NAME.test(name))
      refuse(
        `a generated source is a plain .swift file name, got ${JSON.stringify(name)}`,
      );
  }
}

const OPTIMISATION = {
  release: ['-O', '-whole-module-optimization'],
  local: ['-O'],
  debug: ['-Onone'],
} as const;

interface CompileSwiftInput {
  readonly program: Omit<MacosSwiftProgram, 'kind'>;
  readonly moduleName: string;
  readonly minimumSystem: string;
  /** An empty directory of this build. */
  readonly work: string;
  /** Where the compiler keeps what it made, from one build to the next. */
  readonly cache: string;
  readonly output: string;
  /** The caller's own. Without one the compiler waits for its turn where there is a queue. */
  readonly runner: MacosCommandRunner | undefined;
  /** Types of which the compiler has to say what it knows, for {@link CompiledSwift}. */
  readonly described?: readonly string[];
  /** Somebody waits for the result: a small build then takes all processors that are free. */
  readonly isWatched?: boolean;
  /** Called before a build of many files, which may wait for its turn for minutes. */
  readonly onLargeBuild?: () => void;
}

/** What was compiled for the first of the processors; the types are the same for each. */
export interface CompiledSwift {
  readonly target: string;
  /** As the compiler was given them, those made on the way too. */
  readonly sources: readonly string[];
  /** What it said of the types in `described`. Empty when it was not asked. */
  readonly constants: readonly string[];
}

/** Compiles the sources for each architecture and joins the results into one file. */
export async function compileSwift(input: CompileSwiftInput): Promise<CompiledSwift> {
  const { program, work, output } = input;
  const runner = input.runner ?? createDefaultMacosCommandRunner();
  const slices: string[] = [];
  let compiled: CompiledSwift | undefined;
  for (const architecture of new Set(program.architectures ?? [hostArchitecture()])) {
    const slice = join(work, `program-${architecture}`);
    const made = await compileSlice(input, architecture, slice);
    compiled ??= made;
    slices.push(slice);
  }
  const [only, ...others] = slices;
  if (only !== undefined && others.length === 0) await copyFile(only, output);
  else
    await runOrRefuse(runner, XCRUN_PATH, [
      ...['lipo', '-create', ...slices, '-output', output],
    ]);
  return compiled ?? { target: '', sources: [], constants: [] };
}

/** Asks the compiler for what it knows of these types. The place of the list is a setting of the build. */
async function askOfTypes(
  directory: string,
  types: readonly string[] | undefined,
): Promise<string[]> {
  if (types === undefined) return [];
  const path = join(directory, 'described.json');
  await writeChanged(path, JSON.stringify(types));
  return [
    ...['-emit-const-values', '-Xfrontend', '-const-gather-protocols-file'],
    ...['-Xfrontend', path],
  ];
}

async function compileSlice(
  input: CompileSwiftInput,
  architecture: MacosArchitecture,
  slice: string,
): Promise<CompiledSwift> {
  const { program, moduleName, minimumSystem, work, described } = input;
  const { configuration = 'release', flags = [], generated = {} } = program;
  // Swift starts a program in `main.swift`, and otherwise at `@main`, for which one file needs the flag.
  const isScript = [...program.sources, ...Object.keys(generated)].some(
    (file) => basename(file) === 'main.swift',
  );
  const target = `${architecture}-apple-macosx${minimumSystem}`;
  const common = [
    ...['swiftc', '-swift-version', '6', ...(isScript ? [] : ['-parse-as-library'])],
    ...['-target', target, '-module-name', moduleName],
    ...[...OPTIMISATION[configuration], ...flags],
  ];
  const own = join(work, architecture);
  if (configuration === 'release') {
    const made = await writeFilesChanged(join(own, 'generated'), generated);
    const sources = [...program.sources, ...made];
    const constants = described === undefined ? [] : [join(own, 'constants.json')];
    const told = constants.flatMap((path) => ['-emit-const-values-path', path]);
    const asked = await askOfTypes(own, described);
    const args = [...common, ...asked, ...told, ...sources, '-o', slice];
    await runSwiftCompiler(input, args, { byFile: false });
    return { target, sources, constants };
  }
  // What was compiled without being asked says nothing of its types, so it is kept apart.
  const kind = described === undefined ? configuration : `${configuration}-described`;
  const directory = join(input.cache, `${moduleName}-${kind}-${architecture}`);
  return withCompilerCache({ directory, instead: own }, async (kept) => {
    const made = await writeFilesChanged(join(kept, 'generated'), generated);
    const sources = [...program.sources, ...made];
    const objects = await keepObjects(kept, sources);
    // Another output is another build to the compiler, so it is always the same one.
    const linked = join(kept, 'program');
    const settings = [...common, ...(await askOfTypes(kept, described))];
    const build = await describeBuild(settings, sources);
    const isSmall = await isSmallBuild(kept, build);
    const args = [...settings, ...objects, ...sources, '-o', linked];
    await runSwiftCompiler(input, args, { byFile: true, isSmall });
    await noteBuild(kept, build);
    await copyFile(linked, slice);
    if (described === undefined) return { target, sources, constants: [] };
    // Another build may write there as soon as this one is through.
    const constants: string[] = [];
    for (const [index, source] of sources.entries()) {
      const path = join(work, `${architecture}-${index}.constants.json`);
      await copyFile(constantsOf(kept, source), path);
      constants.push(path);
    }
    return { target, sources, constants };
  });
}

/**
 * Runs the compiler: with a place in the queue of this machine, or at once when there is no queue,
 * when little has to be compiled, or with a runner of the caller.
 */
export async function runSwiftCompiler(
  input: Pick<
    CompileSwiftInput,
    'moduleName' | 'runner' | 'isWatched' | 'onLargeBuild'
  > & {
    readonly program?: Pick<MacosSwiftProgram, 'queueWaitMs'>;
  },
  args: readonly string[],
  { byFile, isSmall = false }: { byFile: boolean; isSmall?: boolean },
): Promise<void> {
  if (!isSmall) input.onLargeBuild?.();
  const options = { timeoutMs: COMPILE_TIMEOUT_MS };
  const withJobs = (jobs: number) => (byFile ? [...args, '-j', String(jobs)] : [...args]);
  if (input.runner === undefined && !isSmall) {
    const queued = withJobs(queuedCompilerJobs());
    const { moduleName } = input;
    const waitMs = input.program?.queueWaitMs;
    const result = await runInBuildQueue({
      ...{ moduleName, executable: XCRUN_PATH, args: queued, ...options },
      ...(waitMs !== undefined && { waitMs }),
    });
    if (result) return void outputOf(XCRUN_PATH, queued, result);
  }
  const runner = input.runner ?? createDefaultMacosCommandRunner();
  const jobs = compilerJobs(isSmall && !input.isWatched ? SMALL_JOBS : undefined);
  await runOrRefuse(runner, XCRUN_PATH, withJobs(jobs), options);
}

/** Options for {@link buildSwiftProgram}. */
export interface BuildSwiftProgramOptions extends Omit<MacosSwiftProgram, 'kind'> {
  /** Absolute path of the program. Its file name is also the name of the Swift module. */
  readonly outputPath: string;
  /** The oldest macOS it runs on. Default `14.0`. */
  readonly minimumSystemVersion?: string;
  readonly runner?: MacosCommandRunner;
}

/**
 * Compiles a program that is no app: one that checks the app's views or takes their pictures, from
 * the same sources and with a flag of its own, such as `flags: ['-D', 'CHECKS']`. It is not signed
 * with a certificate, so it is for this Mac only. A build that fails leaves the previous program.
 */
export async function buildSwiftProgram(
  options: BuildSwiftProgramOptions,
): Promise<void> {
  const { outputPath, minimumSystemVersion, runner, ...program } = options;
  const refuse: Refuse = (message) => {
    throw new MacosAppError('INVALID_CONFIG', `buildSwiftProgram: ${message}`);
  };
  if (!outputPath.startsWith('/'))
    refuse(`outputPath must be an absolute path, got ${outputPath}`);
  const moduleName = basename(outputPath);
  assertSwiftProgram(program, moduleName, refuse);
  assertSystemVersion(minimumSystemVersion, refuse);
  await mkdir(dirname(outputPath), { recursive: true });
  const work = await mkdtemp(join(dirname(outputPath), '.build-'));
  try {
    const output = join(work, moduleName);
    await compileSwift({
      program,
      moduleName,
      minimumSystem: minimumSystemVersion ?? DEFAULT_MINIMUM_SYSTEM,
      work,
      cache: compilerCacheIn(dirname(outputPath)),
      output,
      runner,
    });
    await rename(output, outputPath);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
