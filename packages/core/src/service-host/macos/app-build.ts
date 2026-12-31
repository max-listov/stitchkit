/**
 * Builds a signed `.app` from Swift sources or around a program that is already built.
 *
 * The second form is how a released service gets an app of its own. macOS grants access to the
 * local network, the microphone or a folder to a signed identity; a bare file in a `bin`
 * directory has none that survives an update.
 */
import {
  chmod,
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { serializeCanonicalJson } from '../../internal/canonical-json';
import { computeSha256Hex } from '../artifact-manifest';
import { createDefaultLaunchdHostAdapter, lintLaunchdPlist } from '../launchd-plist';
import type { PlistValue } from '../plist-xml';
import { MacosAppError } from './app-error';
import { addExtensions, assertExtensions, type MacosAppExtension } from './app-extension';
import { assertKeychainGroup } from './app-profile';
import { renderBundleInfoPlist } from './bundle-plist';
import { signMultiComponentAppBundle } from './bundle-sign';
import type { AppBundleSigningComponent } from './bundle-sign-plan';
import type { VerifiedBundleSignature } from './codesign-verify';
import { generateAppIconIcns, type MacosIconSource } from './icon';
import { compileMacosLauncher } from './launcher';
import type { MacosLauncherCommands } from './launcher-job';
import {
  createDefaultMacosCommandRunner,
  isMacosForbiddenBuildRoot,
  type MacosCommandRunner,
} from './runner';
import { launcherName } from './service-programs';
import {
  assertSwiftProgram,
  assertSystemVersion,
  compilerCacheIn,
  compileSwift,
  DEFAULT_MINIMUM_SYSTEM,
  type MacosSwiftProgram,
} from './swift-program';

const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]*$/;
/** A person reads this one, so it may be in any language. */
const APP_NAME = /^[\p{L}\p{N}][\p{L}\p{M}\p{N} ._-]*$/u;

/** A program that is already built, such as the output of `bun build --compile`. */
export interface MacosBuiltProgram {
  readonly kind: 'file';
  /** Absolute path; the file is copied into the app. */
  readonly path: string;
}

/**
 * A small program that starts another one and stays beside it, for the app of a service. macOS gives
 * its rights to the launcher, so a program that can be made to run other code, as every one compiled
 * by Bun can, gets them only from here: with the commands named here, without the variables that do
 * that, and only when it is signed by the same developer. The app is built once for every Mac: launchd
 * gives it the path of the program.
 *
 * The program stands outside the app. macOS takes every program inside an app for the app, whatever it
 * is signed as, so one started there without the launcher would have the rights of the service. The same
 * goes for `helpers`.
 */
export interface MacosLauncherProgram {
  readonly kind: 'launcher';
  /**
   * The product in small letters, for example `home`: the launcher is then called `home-launcher`,
   * which `createMacosService` expects with `processes`. Without it `executableName` applies.
   */
  readonly product?: string;
  /**
   * What the program is started with, each command as its arguments: `[['serve']]`. Any program of the
   * person can write a launchd job for the app, so every other command ends with code 77 before the
   * program runs. A part that differs from one Mac to another is
   *
   * - `{ home: '.config/home/settings.json' }`: this one file of the account;
   * - `{ any: 'word' }`: one value that is no option, such as a name or a number;
   * - `{ any: 'path' }`: any absolute path, for a place nobody can know before. The program then reads,
   *   or runs, what somebody else wrote there, unless it checks the file itself.
   *
   * `any` is for an app whose purpose is to run commands of others, and takes the variables and the
   * directory of the job too. Every program of the person can then run any code with what macOS allows
   * the app: give such an app no rights.
   */
  readonly commands: MacosLauncherCommands;
  /**
   * What the program is signed as: `signing.identifier` of `buildBunProgram`. The launcher ends with
   * code 77 for any other program, also for one of yours: each could be given the commands above and
   * would run them with the rights of this app. To change the identifier, name the new one; name both
   * while programs signed as the old one are still installed without a new app.
   */
  readonly programIdentifiers: readonly string[];
  /**
   * Variables the launcher sets for the program, signed with it. Without one here `PATH`, `HOME`,
   * `TMPDIR`, `USER` and `SHELL` are those of the system, and never those of the job.
   */
  readonly environment?: Readonly<Record<string, string>>;
  /**
   * Names of further variables the program gets from the job, such as those in `environment` of
   * `createMacosService`. Any program of the person can write them: the program must not start what
   * one of them names.
   */
  readonly variables?: readonly string[];
  /**
   * The directory the program starts in, signed with the launcher. Default `/`. `{ any: 'path' }`
   * takes the one of the job, for a program that runs nothing it finds there.
   */
  readonly workingDirectory?: string | { readonly any: 'path' };
  /**
   * Team IDs of other developers whose programs it may run too. For an interpreter, such as a Bun
   * that is not signed again, this means every script this account can write.
   */
  readonly otherTeams?: readonly string[];
}

/** One more program inside the app, signed before the app itself. */
export interface MacosAppHelper
  extends Omit<AppBundleSigningComponent, 'relativePath' | 'hardenedRuntime'> {
  /** Absolute path; the file is copied to `Contents/<directory>/<name>`. */
  readonly path: string;
  /**
   * Default `MacOS`, beside the main program. `Helpers` is for a command with the name of the app:
   * a Mac does not tell `Example` and `example` apart in one directory.
   */
  readonly directory?: 'MacOS' | 'Helpers';
}

/** Options for {@link buildMacosApp}. */
export interface BuildMacosAppOptions {
  /**
   * Absolute directory the app is put into, as `<name>.app`. A name ending in `.noindex` keeps
   * Spotlight from showing the build as a second installed app.
   */
  readonly outputDirectory: string;
  /** What the person reads under the icon, in any language. */
  readonly name: string;
  readonly bundleIdentifier: string;
  readonly version: string;
  readonly program: MacosSwiftProgram | MacosBuiltProgram | MacosLauncherProgram;
  /**
   * The program's file name in the app. Default: `name` without spaces and signs, or the last part
   * of `bundleIdentifier` when `name` has letters beyond the Latin ones.
   */
  readonly executableName?: string;
  /** Further programs by file name. */
  readonly helpers?: Readonly<Record<string, MacosAppHelper>>;
  /**
   * Programs that macOS runs for the app, such as its widgets, by file name. Each gets into the app as
   * `Contents/PlugIns/<name>.appex`, compiled like the app and signed before it.
   */
  readonly extensions?: Readonly<Record<string, MacosAppExtension>>;
  /**
   * How the app shows itself: with a Dock icon (`window`), only in the menu bar (`menu-bar`), or
   * not at all (`background`, for a service).
   */
  readonly presence: 'window' | 'menu-bar' | 'background';
  /** The oldest macOS it runs on. Default `14.0`. */
  readonly minimumSystemVersion?: string;
  /** Further `Info.plist` entries: usage descriptions, `NSBonjourServices`, URL types. */
  readonly infoPlist?: Readonly<Record<string, PlistValue>>;
  readonly icon?: MacosIconSource;
  /** Draws an SVG icon; needed only for an SVG `icon`. */
  readonly rasterizeSvg?: (
    svg: string,
    sizePx: number,
    outPngPath: string,
  ) => Promise<void>;
  /** Files or directories for `Contents/Resources`, by the name they get there. */
  readonly resources?: Readonly<Record<string, string>>;
  readonly signing?: {
    /** A Developer ID identity. Default: the one in the keychain; several are a refusal. */
    readonly identity?: string;
    readonly teamIdentifier?: string;
    /** Absolute path of the entitlements of the app and its main program. */
    readonly entitlementsPath?: string;
    /**
     * Absolute path of a provisioning profile of Apple, which gets into the app. Entitlements that
     * Apple restricts need one, `keychain-access-groups` among them.
     */
    readonly provisioningProfilePath?: string;
    /** Apple's timestamp, required for notarisation. Default `true`; needs the network. */
    readonly timestamp?: boolean;
  };
  readonly runner?: MacosCommandRunner;
}

/** What {@link buildMacosApp} made. */
export interface BuiltMacosApp {
  readonly appPath: string;
  /** Absolute path of the main program inside the app. */
  readonly executablePath: string;
  readonly signature: VerifiedBundleSignature;
}

/** The file name of a program with this name: no spaces and no signs. */
export const programFileName = (name: string) => name.replace(/[^A-Za-z0-9_]/g, '');

/** The file name of the main program when nobody names one. */
export function defaultExecutableName({
  name,
  bundleIdentifier,
}: Pick<BuildMacosAppOptions, 'name' | 'bundleIdentifier'>): string {
  const isLatin = /^[\x20-\x7e]*$/.test(name);
  return programFileName(isLatin ? name : (bundleIdentifier.split('.').at(-1) ?? ''));
}

function invalid(message: string): never {
  throw new MacosAppError('INVALID_CONFIG', `buildMacosApp: ${message}`);
}

function assertAbsolute(what: string, path: string): void {
  if (!path.startsWith('/')) invalid(`${what} must be an absolute path, got ${path}`);
}

/** Where a helper stands in the app. */
const helperPlace = (name: string, { directory = 'MacOS' }: MacosAppHelper) =>
  `Contents/${directory}/${name}`;

/**
 * A resource may have any name that is one file: `MenuBar@2x.png` is how Apple names a picture for a
 * display of double density.
 */
function assertResourceName(name: string): void {
  if (name === '' || name === '.' || name === '..' || /[/\p{Cc}]/u.test(name))
    invalid(`a resource must be a plain file name, got ${JSON.stringify(name)}`);
}

/** A file name that stays inside the directory it is joined to. */
function assertFileName(what: string, name: string, allowed = FILE_NAME): void {
  if (!allowed.test(name) || name.endsWith(' '))
    invalid(`${what} must be a plain file name, got ${JSON.stringify(name)}`);
}

function assertOptions(options: BuildMacosAppOptions, executableName: string): void {
  assertAbsolute('outputDirectory', options.outputDirectory);
  if (isMacosForbiddenBuildRoot(options.outputDirectory))
    invalid(`outputDirectory is not a place to build in: ${options.outputDirectory}`);
  assertFileName('name', options.name, APP_NAME);
  assertFileName('executableName', executableName);
  assertSystemVersion(options.minimumSystemVersion, invalid);
  // The file system of a Mac does not tell the case of letters apart.
  const taken = new Map([
    [`Contents/MacOS/${executableName}`.toLowerCase(), 'main program'],
  ]);
  for (const [name, helper] of Object.entries(options.helpers ?? {})) {
    assertFileName('a helper', name);
    assertAbsolute(`helper ${name}`, helper.path);
    const place = helperPlace(name, helper).toLowerCase();
    const other = taken.get(place);
    if (other !== undefined) invalid(`helper ${name} has the name of the ${other}`);
    taken.set(place, `helper ${name}`);
  }
  for (const [name, path] of Object.entries(options.resources ?? {})) {
    assertResourceName(name);
    assertAbsolute(`resource ${name}`, path);
  }
  const { program } = options;
  if (program.kind === 'file') {
    assertAbsolute('program.path', program.path);
    return;
  }
  if (program.kind === 'launcher') return;
  assertSwiftProgram(program, executableName, invalid);
}

/** The files of the app without its signature. */
async function assemble(input: {
  options: BuildMacosAppOptions;
  executableName: string;
  work: string;
  appPath: string;
  runner: MacosCommandRunner;
}): Promise<readonly AppBundleSigningComponent[]> {
  const { options, executableName, work, appPath, runner } = input;
  const minimumSystem = options.minimumSystemVersion ?? DEFAULT_MINIMUM_SYSTEM;
  const contents = join(appPath, 'Contents');
  const programs = join(contents, 'MacOS');
  const resources = join(contents, 'Resources');
  await mkdir(programs, { recursive: true });
  await mkdir(resources);

  const executable = join(programs, executableName);
  const { program } = options;
  if (program.kind === 'file') await copyFile(program.path, executable);
  else if (program.kind === 'launcher')
    await compileMacosLauncher({
      config: {
        commands: program.commands,
        programIdentifiers: [...program.programIdentifiers],
        ...(program.variables && { variables: program.variables }),
        ...(program.environment && { envOverrides: { ...program.environment } }),
        ...(program.workingDirectory !== undefined && {
          workingDirectory: program.workingDirectory,
        }),
        otherTeams: [...(program.otherTeams ?? [])],
        appIdentifier: options.bundleIdentifier,
      },
      architectures: ['arm64', 'x86_64'],
      minimumSystemVersion: minimumSystem,
      outputPath: executable,
      runner,
    });
  else
    await compileSwift({
      program,
      moduleName: executableName,
      minimumSystem,
      work,
      cache: compilerCacheIn(options.outputDirectory),
      output: executable,
      runner: options.runner,
    });
  await chmod(executable, 0o755);
  for (const [name, helper] of Object.entries(options.helpers ?? {})) {
    const path = join(appPath, helperPlace(name, helper));
    await mkdir(dirname(path), { recursive: true });
    await copyFile(helper.path, path);
    await chmod(path, 0o755);
  }
  for (const [name, path] of Object.entries(options.resources ?? {}))
    await cp(path, join(resources, name), { recursive: true });
  if (options.icon) {
    await generateAppIconIcns({
      source: options.icon,
      outputPath: join(resources, 'AppIcon.icns'),
      runner,
      ...(options.rasterizeSvg && { rasterizeSvg: options.rasterizeSvg }),
    });
  }

  const profile = options.signing?.provisioningProfilePath;
  if (profile !== undefined)
    await copyFile(profile, join(contents, 'embedded.provisionprofile'));

  const infoPlist = renderBundleInfoPlist({
    bundleIdentifier: options.bundleIdentifier,
    bundleName: options.name,
    displayName: options.name,
    executableName,
    bundleVersion: options.version,
    shortVersionString: options.version,
    ...(options.icon && { iconFile: 'AppIcon' }),
    lsBackgroundOnly: options.presence === 'background',
    lsUIElement: options.presence !== 'window',
    lsMinimumSystemVersion: minimumSystem,
    specDigest: computeSha256Hex(
      serializeCanonicalJson([
        options.bundleIdentifier,
        options.version,
        options.presence,
        minimumSystem,
        options.infoPlist ?? {},
      ]),
    ),
    extraEntries: {
      ...(program.kind === 'swift' &&
        options.presence !== 'background' && { NSPrincipalClass: 'NSApplication' }),
      ...options.infoPlist,
    },
  });
  const infoPlistPath = join(contents, 'Info.plist');
  await writeFile(infoPlistPath, infoPlist);
  const adapter = createDefaultLaunchdHostAdapter();
  const lint = (path: string) =>
    lintLaunchdPlist({
      path,
      adapter: {
        ...adapter,
        runCommand: (command, args, commandOptions) =>
          runner.runCommand(command, args, commandOptions),
      },
    });
  await lint(infoPlistPath);
  return addExtensions({
    extensions: options.extensions ?? {},
    app: {
      ...{ name: options.name, version: options.version, minimumSystem },
      bundleIdentifier: options.bundleIdentifier,
    },
    like:
      program.kind === 'swift'
        ? { architectures: program.architectures, configuration: program.configuration }
        : { architectures: ['arm64', 'x86_64'] },
    ...{ appPath, work, lint, runner: options.runner },
    cache: compilerCacheIn(options.outputDirectory),
  });
}

const nameOf = (options: BuildMacosAppOptions) => {
  const { executableName, program } = options;
  if (program.kind !== 'launcher' || program.product === undefined)
    return executableName ?? defaultExecutableName(options);
  if (executableName !== undefined)
    invalid('executableName is given by `product` of the launcher');
  return launcherName(program.product);
};

/**
 * Builds and signs `<outputDirectory>/<name>.app`. The app is made beside its place and moved there
 * when it is signed and verified, so a build that fails leaves the previous one as it was.
 */
export async function buildMacosApp(
  options: BuildMacosAppOptions,
): Promise<BuiltMacosApp> {
  const executableName = nameOf(options);
  assertOptions(options, executableName);
  const runner = options.runner ?? createDefaultMacosCommandRunner();
  const signing = options.signing ?? {};
  if (signing.provisioningProfilePath !== undefined)
    assertAbsolute('signing.provisioningProfilePath', signing.provisioningProfilePath);
  await assertKeychainGroup({
    entitlementsPath: signing.entitlementsPath,
    provisioningProfilePath: signing.provisioningProfilePath,
    invalid,
  });
  const { extensions = {}, bundleIdentifier } = options;
  await assertExtensions({ extensions, bundleIdentifier }, executableName, invalid);
  await mkdir(options.outputDirectory, { recursive: true });
  const work = await mkdtemp(join(options.outputDirectory, '.build-'));
  try {
    const built = join(work, `${options.name}.app`);
    const inside = await assemble({
      ...{ options, executableName, work, runner },
      appPath: built,
    });
    const { signature } = await signMultiComponentAppBundle({
      bundlePath: built,
      expectedBundleId: options.bundleIdentifier,
      components: [
        ...Object.entries(options.helpers ?? {}).map(([name, helper]) => ({
          relativePath: helperPlace(name, helper),
          ...(helper.entitlementsPath !== undefined && {
            entitlementsPath: helper.entitlementsPath,
          }),
          ...(helper.identifier !== undefined && { identifier: helper.identifier }),
          ...(helper.smoke !== undefined && { smoke: helper.smoke }),
        })),
        ...inside,
      ],
      timestamp: signing.timestamp ?? true,
      runner,
      ...(signing.identity !== undefined && { identity: signing.identity }),
      ...(signing.teamIdentifier !== undefined && {
        expectedTeamId: signing.teamIdentifier,
      }),
      ...(signing.entitlementsPath !== undefined && {
        bundleEntitlementsPath: signing.entitlementsPath,
      }),
    });
    const appPath = join(options.outputDirectory, `${options.name}.app`);
    await rm(appPath, { recursive: true, force: true });
    await rename(built, appPath);
    return {
      appPath,
      executablePath: join(appPath, 'Contents', 'MacOS', executableName),
      signature: { ...signature, bundlePath: appPath },
    };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
