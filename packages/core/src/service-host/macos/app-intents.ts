/**
 * What the buttons of a widget do, described for macOS: `Contents/Resources/Metadata.appintents`.
 *
 * macOS performs a press by this description. Without it a button is drawn, takes the press and does
 * nothing, and nobody says why. The Swift compiler does not write it: it can only say what it knows of
 * some types, and a tool that comes with Xcode alone makes the description from that.
 */
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { outputOf, runOrRefuse, XCRUN_PATH } from './app-command';
import { MacosAppError } from './app-error';
import { createDefaultMacosCommandRunner, type MacosCommandRunner } from './runner';
import type { CompiledSwift, MacosSwiftProgram } from './swift-program';

const PROCESSOR = 'appintentsmetadataprocessor';
/** A file cannot name `AppIntent` without this import, whatever the other files of the module import. */
const IMPORTS_INTENTS =
  /^[ \t]*(?:(?:@\w+(?:\([^)]*\))?|public|package|internal|fileprivate|private)\s+)*import\s+(?:\w+\s+)?AppIntents\b/m;
/** The types the description is made of. The list is the one Xcode gives to the compiler. */
export const DESCRIBED_TYPES = [
  ...['AnyResolverProviding', 'AppEntity', 'AppEnum', 'AppExtension', 'AppIntent'],
  ...['AppIntentsPackage', 'AppShortcutProviding', 'AppShortcutsProvider'],
  ...['AppUnionValue', 'AppUnionValueCasesProviding', 'DynamicMigration_v1'],
  ...['DynamicOptionsProvider', 'EntityQuery', 'ExtensionPointDefining'],
  ...['IntentValueQuery', 'Resolver', 'StaticMigration_v1', 'TransientEntity'],
  ...['_AssistantIntentsProvider', '_GenerativeFunctionExtractable'],
  '_IntentValueRepresentable',
];

/** Whether any of the sources can have an intent. Without one no Xcode is needed. */
export async function usesAppIntents(
  program: Pick<MacosSwiftProgram, 'sources' | 'generated'>,
): Promise<boolean> {
  const written = await Promise.all(
    program.sources.map((path) => readFile(path, 'utf8')),
  );
  return [...written, ...Object.values(program.generated ?? {})].some((text) =>
    IMPORTS_INTENTS.test(text),
  );
}

/** The Xcode of this Mac: the one the caller has chosen, or the one of `xcode-select`. */
async function findXcode(runner: MacosCommandRunner, what: string) {
  const args = ['--find', PROCESSOR];
  for (const env of [undefined, { DEVELOPER_DIR: '' }]) {
    // The compiler may be the one of the command line tools, which do not have this tool.
    const options = env && { env };
    const found = await runner.runCommand(XCRUN_PATH, args, options);
    if (found.exitCode !== 0) continue;
    const xcrun = async (...of: string[]) =>
      (await runOrRefuse(runner, XCRUN_PATH, of, options)).trim();
    return { xcrun, tool: outputOf(XCRUN_PATH, args, found).trim() };
  }
  throw new MacosAppError(
    'COMMAND_FAILED',
    `${what} uses App Intents. macOS needs a description of them, and the tool that writes it, ${PROCESSOR}, comes with Xcode only. Install Xcode and choose it with xcode-select.`,
  );
}

/** Writes the description of the intents into `resources`, when there are any. */
export async function describeIntents(input: {
  readonly what: string;
  readonly moduleName: string;
  readonly minimumSystem: string;
  readonly compiled: CompiledSwift;
  readonly work: string;
  readonly resources: string;
  readonly runner: MacosCommandRunner | undefined;
}): Promise<void> {
  const { what, moduleName, minimumSystem, compiled, work, resources } = input;
  const told = await Promise.all(
    compiled.constants.map((path) => readFile(path, 'utf8')),
  );
  if (told.every((text) => text.trim() === '[]')) return;
  const runner = input.runner ?? createDefaultMacosCommandRunner();
  const { xcrun, tool } = await findXcode(runner, what);
  const [sdk, version] = await Promise.all([
    xcrun('--sdk', 'macosx', '--show-sdk-path'),
    xcrun('xcodebuild', '-version'),
  ]);
  const build = /Build version (\S+)/.exec(version)?.[1];
  if (build === undefined)
    throw new MacosAppError(
      'COMMAND_FAILED',
      `Xcode does not say its version: ${version}`,
    );
  const listOf = async (name: string, paths: readonly string[]) => {
    const path = join(work, name);
    await writeFile(path, `${paths.join('\n')}\n`);
    return path;
  };
  await mkdir(resources, { recursive: true });
  const said = await xcrun(
    ...[PROCESSOR, '--output', resources, '--toolchain-dir', join(tool, '../../..')],
    ...['--module-name', moduleName, '--sdk-root', sdk, '--xcode-version', build],
    ...['--platform-family', 'macOS', '--deployment-target', minimumSystem],
    ...['--target-triple', compiled.target],
    ...['--source-file-list', await listOf('sources.txt', compiled.sources)],
    ...['--swift-const-vals-list', await listOf('constants.txt', compiled.constants)],
    '--force',
  );
  // It also ends well when it has written nothing.
  if (!existsSync(join(resources, 'Metadata.appintents', 'extract.actionsdata')))
    throw new MacosAppError(
      'COMMAND_FAILED',
      `${what} uses App Intents, and ${PROCESSOR} wrote no description of them: ${said}`,
    );
}
