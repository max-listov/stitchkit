#!/usr/bin/env bun
/**
 * The service and the owner's app on this Mac, one command each:
 *
 *   bun run mac install     build, sign and start the service; also the update
 *   bun run mac app         build, sign and open the menu bar app
 *   bun run mac status | restart | stop | uninstall
 *
 * It needs Apple's command line tools and a Developer ID certificate in the keychain.
 */
import { readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createUnixClientTransport, generateSwiftSDK } from 'stitchkit/server';
import { buildBunProgram } from 'stitchkit/service-host';
import {
  buildMacosApp,
  createMacosService,
  installMacosApp,
  installMacosProgram,
  macosServiceAppPath,
  uninstallMacosApp,
  verifySignedBundle,
} from 'stitchkit/service-host/macos';
import packageJson from '../package.json';
import { readStateDirectory } from '../packages/core/src/env';
import {
  identity,
  OverviewSchema,
  ownerContract,
  statePaths,
} from '../packages/shared/src';

const root = resolve(import.meta.dir, '..');
/** Spotlight skips a `.noindex` directory, so a build is not shown as a second installed app. */
const outputDirectory = join(root, 'macos', '.build.noindex');
const paths = statePaths(readStateDirectory());
// program-folder: macOS Console.app standard launchd log location
const logPath = join(homedir(), 'Library', 'Logs', `${identity.slug}.log`);
const ownerApp = {
  bundlePath: join(homedir(), 'Applications', `${identity.name}.app`),
  bundleIdentifier: identity.appBundle,
};

/**
 * What the processes are called in the list of processes: `<product>-launcher`, `<product>-service`.
 * macOS cuts a name after 31 characters.
 */
const product = identity.slug.slice(0, 20).replace(/-+$/, '');
/** Another identity than the app: only what its launcher starts has the rights of the service. */
const programIdentifier = `${identity.serviceBundle}.program`;
/** What the service is started with. */
const serviceCommand = ['serve'];

async function buildService() {
  // One file that reads no code and no variables from the directory it starts in.
  const program = await buildBunProgram({
    entry: join(root, 'packages/core/src/cli.ts'),
    outputPath: join(outputDirectory, 'program'),
    signing: { identifier: programIdentifier },
  });
  const app = await buildMacosApp({
    outputDirectory,
    name: `${identity.name} Service`,
    bundleIdentifier: identity.serviceBundle,
    version: packageJson.version,
    presence: 'background',
    // macOS gives its rights to the launcher, which keeps them from any other code: it starts the
    // program with these commands and variables, whatever another program asks launchd for.
    program: {
      kind: 'launcher',
      product,
      commands: [serviceCommand],
      programIdentifiers: [programIdentifier],
      environment: {
        STATE_DIR: paths.directory,
        LOG_FILE: logPath,
        ...(program.signature && { OWNER_TEAM_ID: program.signature.teamIdentifier }),
      },
    },
    // A service that looks for devices in the network says so here:
    // infoPlist: {
    //   NSLocalNetworkUsageDescription: '…',
    //   NSBonjourServices: ['_hap._tcp'],
    // },
  });
  return {
    team: app.signature.teamIdentifier,
    app: app.appPath,
    program: program.path,
  };
}

const buildOwnerApp = () =>
  buildMacosApp({
    outputDirectory,
    name: identity.name,
    executableName: 'OwnerApp',
    bundleIdentifier: identity.appBundle,
    version: packageJson.version,
    presence: 'menu-bar',
    program: {
      kind: 'swift',
      sources: readdirSync(join(root, 'macos', 'App'))
        .filter((name) => name.endsWith('.swift'))
        .map((name) => join(root, 'macos', 'App', name)),
      generated: {
        ...generateSwiftSDK({
          services: { owner: { contract: ownerContract } },
          types: { Overview: OverviewSchema },
          unixSocket: true,
          ownerCheck: true,
        }),
        'AppInfo.swift': `enum AppInfo {
    static let name = ${JSON.stringify(identity.name)}
    static let ownerSocket = ${JSON.stringify(paths.ownerSocket)}
}
`,
      },
    },
  });

/** Who signed the service that is installed; asked only when it stands in an unexpected place. */
async function installedTeam(): Promise<string> {
  const bundlePath = macosServiceAppPath({ name: identity.name });
  const { teamIdentifier } = await verifySignedBundle({
    bundlePath,
    expectedBundleId: identity.serviceBundle,
  });
  return teamIdentifier;
}

/**
 * The app of the service stands in `~/.local/libexec`, out of the list of apps, and the program beside
 * it. `built` is known only while installing.
 */
function service(built?: Awaited<ReturnType<typeof buildService>>) {
  const needsBuild = () => new Error('Run `bun run mac install`');
  return createMacosService({
    label: identity.serviceBundle,
    bundle: {
      name: identity.name,
      identifier: identity.serviceBundle,
      teamIdentifier: async () => built?.team ?? (await installedTeam()),
      install: (bundlePath) => {
        if (!built) throw needsBuild();
        return installMacosApp({
          source: built.app,
          bundlePath,
          bundleIdentifier: identity.serviceBundle,
          teamIdentifier: built.team,
          running: 'leave',
        });
      },
    },
    // A helper of the service: name it in `helpers` and start it with `serviceHelper`.
    processes: { product },
    program: {
      args: serviceCommand,
      install: (path) => {
        if (!built) throw needsBuild();
        return installMacosProgram({
          source: built.program,
          path,
          identifier: programIdentifier,
          teamIdentifier: built.team,
        });
      },
    },
    logPath,
    async ready(signal) {
      const transport = createUnixClientTransport({ socketPath: paths.programSocket });
      try {
        while (!signal.aborted) {
          // Any answer will do: without a key it is a refusal.
          const answer = await transport
            .fetch('http://service/service/me', { signal })
            .catch(() => undefined);
          if (answer) return 'current';
          await Bun.sleep(100);
        }
        throw signal.reason;
      } finally {
        await transport.close();
      }
    },
  });
}

const commands: Record<string, () => Promise<unknown>> = {
  async install() {
    return service(await buildService()).install();
  },
  async app() {
    const built = await buildOwnerApp();
    return installMacosApp({
      ...ownerApp,
      source: built.appPath,
      teamIdentifier: built.signature.teamIdentifier,
      open: true,
    });
  },
  status: () => service().status(),
  restart: () => service().restart(),
  stop: () => service().stop(),
  /** Takes both apps away. The database, the keys and the log stay. */
  async uninstall() {
    const removedApp = await uninstallMacosApp(ownerApp);
    return { service: await service().uninstall({ app: 'remove' }), app: removedApp };
  },
};

const [name = ''] = process.argv.slice(2);
const command = commands[name];
if (!command) {
  console.error(`Usage: bun run mac ${Object.keys(commands).join(' | ')}`);
  process.exit(2);
}
if (process.platform !== 'darwin') {
  console.error(
    'These commands need a Mac. Elsewhere, start `bun run start` with your supervisor.',
  );
  process.exit(1);
}
console.log(await command());
