/** A service with names on a fake Mac: its app, its program and what launchd is told. */
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type BuildMacosAppOptions,
  buildMacosApp,
  createMacosService,
  installMacosApp,
  installMacosProgram,
  type MacosServiceOptions,
  type MacosServiceSchedule,
  macosServiceAppPath,
} from '../../src/entrypoints/service-host/macos';
import { createTestMac } from '../../src/entrypoints/testing/macos';

export const ID = 'com.example.home.service';
/** The team of the Developer ID in the keychain of a test Mac. */
export const TEAM = 'A1B2C3D4E5';
export const LABEL = 'com.example.home';
const roots: string[] = [];
export function removeServices() {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}

export async function namedService() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'sk-names-')));
  roots.push(home);
  const mac = createTestMac();
  const written = join(home, 'program');
  /** Signs a file as the program of the service. */
  const signProgram = (path: string, identifier = `${ID}.program`) =>
    mac.sign(path, { identifier, team: TEAM, runtime: true });
  /** A build of the program, signed by the developer of the app and not as the app. */
  const release = (
    content: string,
    { identifier = `${ID}.program`, team = TEAM } = {},
  ) => {
    writeFileSync(written, content, { mode: 0o755 });
    mac.sign(written, { identifier, team, runtime: true });
  };
  release('one');
  const build = (options: Partial<BuildMacosAppOptions> = {}) =>
    buildMacosApp({
      outputDirectory: join(home, 'build'),
      name: 'Home Service',
      bundleIdentifier: ID,
      version: '1.0.0',
      program: {
        kind: 'launcher',
        product: 'home',
        commands: [['serve']],
        programIdentifiers: [`${ID}.program`],
        variables: ['MODE'],
      },
      presence: 'background',
      runner: mac.runner,
      ...options,
    });
  let source = (await build()).appPath;
  const placedAt = macosServiceAppPath({ name: 'Home', homeDirectory: home });
  const answer = { ready: true };
  const description = {
    label: LABEL,
    bundle: {
      name: 'Home',
      identifier: ID,
      teamIdentifier: TEAM,
      install: (bundlePath: string) =>
        installMacosApp({
          source,
          bundlePath,
          bundleIdentifier: ID,
          teamIdentifier: TEAM,
          running: 'leave',
          runner: mac.runner,
          adapter: mac.swap,
        }),
    },
    processes: { product: 'home', helpers: ['watcher'] },
    program: {
      args: ['serve'],
      install: (path: string) =>
        installMacosProgram({
          ...{ source: written, path, identifier: `${ID}.program` },
          ...{ teamIdentifier: TEAM, runner: mac.runner },
        }),
    },
    logPath: join(home, 'home.log'),
    homeDirectory: home,
    adapter: mac.launchd,
    runner: mac.runner,
  };
  const service = (options: Partial<MacosServiceOptions> = {}) =>
    createMacosService({
      ...description,
      // Without an answer the next build is silent, and the one from before answers as what it is.
      ready: () => {
        if (answer.ready) return Promise.resolve('current');
        const program = join(programs, 'home-service');
        return existsSync(program) && readFileSync(program, 'utf8') !== 'one'
          ? new Promise(() => undefined)
          : Promise.resolve('outdated');
      },
      readyTimeoutMs: 30,
      ...options,
    });
  /** The same program, which does its work and ends. */
  const scheduled = (schedule: MacosServiceSchedule) =>
    createMacosService({ ...description, schedule });
  const plistPath = join(home, 'Library', 'LaunchAgents', `${LABEL}.plist`);
  const programs = join(home, '.local', 'libexec', `${LABEL}.programs`);
  const inApp = (name: string) => join(placedAt, 'Contents', 'MacOS', name);
  /** Everything that is started, as `name:content`. */
  const names = () =>
    existsSync(programs)
      ? readdirSync(programs)
          .sort()
          .map((name) => `${name}:${readFileSync(join(programs, name), 'utf8')}`)
      : [];
  /** What launchd is told to start, in order. */
  const started = () =>
    [
      ...(/<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/
        .exec(readFileSync(plistPath, 'utf8'))?.[1]
        ?.matchAll(/<string>([^<]*)<\/string>/g) ?? []),
    ].map(([, value]) => value);
  async function replaceApp(options: Partial<BuildMacosAppOptions>) {
    source = (await build({ outputDirectory: join(home, 'next'), ...options })).appPath;
  }
  return {
    ...{
      home,
      mac,
      written,
      release,
      signProgram,
      build,
      replaceApp,
      placedAt,
      answer,
      service,
      scheduled,
    },
    ...{ plistPath, programs, inApp, names, started },
  };
}
