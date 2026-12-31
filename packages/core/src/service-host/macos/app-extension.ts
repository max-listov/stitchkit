/**
 * A program that macOS itself runs for an app, such as its widgets: `Contents/PlugIns/<name>.appex`.
 *
 * It is a bundle inside the app with a program, a description and a signature of its own. macOS finds it
 * through the app, so it is built and signed with the app and never installed alone.
 */
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  type PlistValue,
  renderPlistDocument,
  renderPlistKeyElement,
  renderPlistValue,
} from '../plist-xml';
import { DESCRIBED_TYPES, describeIntents, usesAppIntents } from './app-intents';
import type { AppBundleSigningComponent } from './bundle-sign-plan';
import { parseCodesignEntitlements } from './entitlements-xml';
import type { MacosCommandRunner } from './runner';
import {
  assertSwiftProgram,
  compileSwift,
  type MacosSwiftProgram,
} from './swift-program';

const SANDBOX = 'com.apple.security.app-sandbox';
const EXTENSION_POINT = /^[A-Za-z0-9][A-Za-z0-9.-]*$/;
const IDENTIFIER = /^[A-Za-z0-9.-]+$/;
/** macOS starts an extension in its own way: it has no `main` that anybody calls. */
const EXTENSION_FLAGS = [
  '-application-extension',
  ...['-Xlinker', '-e', '-Xlinker', '_NSExtensionMain'],
];
const SANDBOX_ONLY = renderPlistDocument([
  `    ${renderPlistKeyElement(SANDBOX, SANDBOX)}`,
  renderPlistValue(SANDBOX, true, { indent: 4 }),
]);

/** A program that macOS runs for the app, for example the widgets of the app. */
export interface MacosAppExtension {
  /** The part of macOS it belongs to: `com.apple.widgetkit-extension` for widgets. */
  readonly point: string;
  /** Its own Swift sources with `@main`. It is compiled for the same processors as the app. */
  readonly program: Omit<MacosSwiftProgram, 'architectures' | 'configuration'>;
  /** Begins with the identifier of the app and a dot. Default `<bundleIdentifier>.<name>`. */
  readonly bundleIdentifier?: string;
  /** What the person reads, for example in the list of widgets. Default: the name of the app. */
  readonly displayName?: string;
  /** Further `Info.plist` entries. What `NSExtension` has here is kept beside the point. */
  readonly infoPlist?: Readonly<Record<string, PlistValue>>;
  /**
   * Absolute path of its entitlements. macOS starts an extension only in the sandbox, so
   * `com.apple.security.app-sandbox` has to be among them. Default: the sandbox alone.
   */
  readonly entitlementsPath?: string;
}

/** By file name, which is also the Swift module of each. */
type MacosAppExtensions = Readonly<Record<string, MacosAppExtension>>;

type Refuse = (message: string) => never;

interface ExtensionsOfApp {
  readonly extensions: MacosAppExtensions;
  readonly bundleIdentifier: string;
}

const placeOf = (name: string) => `Contents/PlugIns/${name}.appex`;
const identifierOf = (app: string, name: string, extension: MacosAppExtension) =>
  extension.bundleIdentifier ?? `${app}.${name}`;
const isRecord = (
  value: PlistValue | undefined,
): value is { readonly [key: string]: PlistValue | undefined } =>
  typeof value === 'object' && !Array.isArray(value);

/** What is written here. Every other key of the `Info.plist` is the extension's. */
function ownEntries(input: {
  name: string;
  extension: MacosAppExtension;
  app: DescribedApp;
}): Record<string, PlistValue> {
  const { name, extension, app } = input;
  const given = extension.infoPlist?.NSExtension;
  return {
    CFBundleDisplayName: extension.displayName ?? app.name,
    CFBundleExecutable: name,
    CFBundleIdentifier: identifierOf(app.bundleIdentifier, name, extension),
    CFBundleInfoDictionaryVersion: '6.0',
    CFBundleName: name,
    CFBundlePackageType: 'XPC!',
    CFBundleShortVersionString: app.version,
    // Without it macOS does not list the extension, and nobody says why.
    CFBundleSupportedPlatforms: ['MacOSX'],
    CFBundleVersion: app.version,
    LSMinimumSystemVersion: app.minimumSystem,
    NSExtension: {
      ...(isRecord(given) && given),
      NSExtensionPointIdentifier: extension.point,
    },
  };
}

interface DescribedApp {
  readonly name: string;
  readonly bundleIdentifier: string;
  readonly version: string;
  readonly minimumSystem: string;
}

/** Refuses what macOS would later pass over in silence: an extension it does not take is just not there. */
export async function assertExtensions(
  { extensions, bundleIdentifier }: ExtensionsOfApp,
  executableName: string,
  refuse: Refuse,
): Promise<void> {
  // The file system of a Mac does not tell the case of letters apart, and each has its own Swift module.
  const taken = new Map([[executableName.toLowerCase(), 'the main program']]);
  const identifiers = new Set<string>();
  for (const [name, extension] of Object.entries(extensions)) {
    const what = `extension ${name}`;
    assertSwiftProgram(extension.program, name, (message) =>
      refuse(`${what}: ${message}`),
    );
    const other = taken.get(name.toLowerCase());
    if (other !== undefined) refuse(`${what} has the name of ${other}`);
    taken.set(name.toLowerCase(), `the ${what}`);
    if (!EXTENSION_POINT.test(extension.point))
      refuse(`${what}: point is not an extension point: ${extension.point}`);
    const identifier = identifierOf(bundleIdentifier, name, extension);
    if (!identifier.startsWith(`${bundleIdentifier}.`) || !IDENTIFIER.test(identifier))
      refuse(`${what}: bundleIdentifier has to begin with ${bundleIdentifier}.`);
    if (identifiers.has(identifier))
      refuse(`${what}: another extension has the identifier ${identifier}`);
    identifiers.add(identifier);
    const { entitlementsPath, infoPlist = {} } = extension;
    const app = { name: '', bundleIdentifier, version: '', minimumSystem: '' };
    for (const key of Object.keys(ownEntries({ name, extension, app })))
      if (key in infoPlist && key !== 'NSExtension')
        refuse(`${what}: ${key} is written by buildMacosApp`);
    const { NSExtension } = infoPlist;
    if (NSExtension !== undefined && !isRecord(NSExtension))
      refuse(`${what}: NSExtension has to be a dictionary`);
    if (entitlementsPath === undefined) continue;
    if (!entitlementsPath.startsWith('/'))
      refuse(
        `${what}: entitlementsPath must be an absolute path, got ${entitlementsPath}`,
      );
    const rights = parseCodesignEntitlements(await readFile(entitlementsPath, 'utf8'));
    if (rights[SANDBOX] !== true)
      refuse(`${what}: macOS starts it only with ${SANDBOX} in ${entitlementsPath}`);
  }
}

/** Compiles the extensions into the app; answers what of it has to be signed. */
export async function addExtensions(input: {
  readonly extensions: MacosAppExtensions;
  readonly appPath: string;
  readonly app: DescribedApp;
  /** How the program of the app is compiled. One that is not compiled here may run on every Mac. */
  readonly like: Pick<MacosSwiftProgram, 'architectures' | 'configuration'>;
  readonly work: string;
  readonly cache: string;
  readonly runner: MacosCommandRunner | undefined;
  readonly lint: (infoPlistPath: string) => Promise<void>;
}): Promise<AppBundleSigningComponent[]> {
  const { appPath, app, cache, runner } = input;
  const components: AppBundleSigningComponent[] = [];
  for (const [name, extension] of Object.entries(input.extensions)) {
    const contents = join(appPath, placeOf(name), 'Contents');
    const work = join(input.work, 'extensions', name);
    for (const path of [join(contents, 'MacOS'), work])
      await mkdir(path, { recursive: true });
    const output = join(contents, 'MacOS', name);
    const { program } = extension;
    const hasIntents = await usesAppIntents(program);
    const compiled = await compileSwift({
      program: {
        ...{ ...program, ...input.like },
        flags: [...(program.flags ?? []), ...EXTENSION_FLAGS],
      },
      ...{ moduleName: name, minimumSystem: app.minimumSystem },
      ...{ work, cache, output, runner },
      ...(hasIntents && { described: DESCRIBED_TYPES }),
    });
    if (hasIntents)
      await describeIntents({
        ...{ what: `extension ${name}`, moduleName: name, compiled, work, runner },
        ...{ minimumSystem: app.minimumSystem, resources: join(contents, 'Resources') },
      });
    await chmod(output, 0o755);
    const entries = {
      CFBundleDevelopmentRegion: 'en',
      ...extension.infoPlist,
      ...ownEntries({ name, extension, app }),
    };
    const infoPlist = join(contents, 'Info.plist');
    await writeFile(
      infoPlist,
      renderPlistDocument(
        Object.entries(entries).map(
          ([key, value]) =>
            `    ${renderPlistKeyElement(key, key)}\n${renderPlistValue(key, value, { indent: 4 })}`,
        ),
      ),
    );
    await input.lint(infoPlist);
    let { entitlementsPath } = extension;
    if (entitlementsPath === undefined) {
      entitlementsPath = join(work, 'sandbox.entitlements');
      await writeFile(entitlementsPath, SANDBOX_ONLY);
    }
    components.push({
      relativePath: placeOf(name),
      identifier: identifierOf(app.bundleIdentifier, name, extension),
      entitlementsPath,
    });
  }
  return components;
}

/** The files an extension is made of. */
export const filesOfExtensions = (extensions: MacosAppExtensions = {}): string[] =>
  Object.values(extensions).flatMap(({ program, entitlementsPath }) => [
    ...program.sources,
    ...(entitlementsPath === undefined ? [] : [entitlementsPath]),
  ]);
