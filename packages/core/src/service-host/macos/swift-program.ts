/** One program from Swift files: the main one of an app, or a tool that never becomes an app. */
import { copyFile, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { outputOf, runOrRefuse, XCRUN_PATH } from './app-command';
import { MacosAppError } from './app-error';
import { runInBuildQueue } from './build-queue';
import { createDefaultMacosCommandRunner, type MacosCommandRunner } from './runner';

const COMPILE_TIMEOUT_MS = 10 * 60_000;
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
  /** `release` optimises, `debug` compiles faster. Default `release`. */
  readonly configuration?: 'release' | 'debug';
  /** Further arguments of `swiftc`, for example `['-warnings-as-errors']`. */
  readonly flags?: readonly string[];
}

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
  for (const name of Object.keys(program.generated ?? {})) {
    if (!SWIFT_FILE_NAME.test(name))
      refuse(
        `a generated source is a plain .swift file name, got ${JSON.stringify(name)}`,
      );
  }
}

/** Compiles the sources for each architecture and joins the results into one file. */
export async function compileSwift(input: {
  program: Omit<MacosSwiftProgram, 'kind'>;
  moduleName: string;
  minimumSystem: string;
  work: string;
  output: string;
  /** The caller's own. Without one the compiler waits for its turn where there is a queue. */
  runner: MacosCommandRunner | undefined;
}): Promise<void> {
  const { program, moduleName, minimumSystem, work, output } = input;
  const runner = input.runner ?? createDefaultMacosCommandRunner();
  const compile = async (args: readonly string[]) => {
    const options = { timeoutMs: COMPILE_TIMEOUT_MS };
    const queued =
      input.runner === undefined &&
      (await runInBuildQueue({
        label: `${moduleName}-swift`,
        executable: XCRUN_PATH,
        args,
        ...options,
      }));
    if (queued) outputOf(XCRUN_PATH, args, queued);
    else await runOrRefuse(runner, XCRUN_PATH, args, options);
  };
  const generated = join(work, 'generated');
  await mkdir(generated);
  const sources = [...program.sources];
  for (const [name, text] of Object.entries(program.generated ?? {})) {
    const path = join(generated, name);
    await writeFile(path, text);
    sources.push(path);
  }
  const architectures = [...new Set(program.architectures ?? [hostArchitecture()])];
  const slices: string[] = [];
  for (const architecture of architectures) {
    const slice = join(work, `program-${architecture}`);
    await compile([
      'swiftc',
      '-swift-version',
      '6',
      '-parse-as-library',
      '-target',
      `${architecture}-apple-macosx${minimumSystem}`,
      '-module-name',
      moduleName,
      ...(program.configuration === 'debug'
        ? ['-Onone']
        : ['-O', '-whole-module-optimization']),
      ...(program.flags ?? []),
      ...sources,
      '-o',
      slice,
    ]);
    slices.push(slice);
  }
  const [only, ...others] = slices;
  if (only !== undefined && others.length === 0) await copyFile(only, output);
  else
    await runOrRefuse(runner, XCRUN_PATH, [
      'lipo',
      '-create',
      ...slices,
      '-output',
      output,
    ]);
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
      output,
      runner,
    });
    await rename(output, outputPath);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
