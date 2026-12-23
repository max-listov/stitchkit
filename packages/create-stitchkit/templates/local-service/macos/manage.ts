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
import { mkdirSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createUnixClientTransport, generateSwiftSDK } from 'stitchkit/server';
import {
  buildMacosApp,
  createMacosService,
  installMacosApp,
  uninstallMacosApp,
} from 'stitchkit/service-host/macos';
import packageJson from '../package.json';
import {
  identity,
  OverviewSchema,
  ownerContract,
  statePaths,
} from '../packages/shared/src';

const root = resolve(import.meta.dir, '..');
/** Spotlight skips a `.noindex` directory, so a build is not shown as a second installed app. */
const outputDirectory = join(root, 'macos', '.build.noindex');
const applications = join(homedir(), 'Applications');
const paths = statePaths();
const logPath = join(homedir(), 'Library', 'Logs', `${identity.slug}.log`);
const serviceApp = join(applications, `${identity.name} Service.app`);
const ownerApp = {
  bundlePath: join(applications, `${identity.name}.app`),
  bundleIdentifier: identity.appBundle,
};

async function buildService() {
  mkdirSync(outputDirectory, { recursive: true });
  const program = join(outputDirectory, 'program');
  const build = Bun.spawnSync(
    [
      process.execPath,
      'build',
      '--compile',
      join(root, 'packages/core/src/cli.ts'),
      '--outfile',
      program,
    ],
    { stdio: ['ignore', 'inherit', 'inherit'] },
  );
  if (build.exitCode !== 0) throw new Error('The service did not compile');
  return buildMacosApp({
    outputDirectory,
    name: `${identity.name} Service`,
    executableName: identity.slug,
    bundleIdentifier: identity.serviceBundle,
    version: packageJson.version,
    presence: 'background',
    program: { kind: 'file', path: program },
    // Bun compiles JavaScript while it runs, which the hardened runtime forbids otherwise.
    signing: { entitlementsPath: join(root, 'macos', 'bun.entitlements') },
    // A service that looks for devices in the network says so here:
    // infoPlist: {
    //   NSLocalNetworkUsageDescription: '…',
    //   NSBonjourServices: ['_hap._tcp'],
    // },
  });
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

/** `team` is known only while installing: it is the developer who signed the service. */
function service(team?: string, source?: string) {
  return createMacosService({
    label: identity.serviceBundle,
    bundle: {
      path: serviceApp,
      identifier: identity.serviceBundle,
      install: () => {
        if (!team || !source) throw new Error('Run `bun run mac install`');
        return installMacosApp({
          source,
          bundlePath: serviceApp,
          bundleIdentifier: identity.serviceBundle,
          teamIdentifier: team,
          running: 'leave',
        });
      },
    },
    program: { executable: identity.slug, args: ['serve'] },
    environment: {
      STATE_DIR: paths.directory,
      LOG_FILE: logPath,
      ...(team && { OWNER_TEAM_ID: team }),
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
    const built = await buildService();
    return service(built.signature.teamIdentifier, built.appPath).install();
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
