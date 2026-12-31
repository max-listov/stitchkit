import { mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { missingInDarwinSignature } from '../packages/core/scripts/darwin-signature';
import { NativeAssetManifestSchema } from '../packages/core/src/files/native-packaging-layout';
import {
  packageDirectory,
  RELEASE_TARGETS,
  type ReleaseTrain,
  readReleaseTrain,
} from './release-train';

export interface PackReleaseTrainDependencies {
  readonly root: string;
  readonly destination?: string;
  readonly train?: ReleaseTrain;
  readonly run?: (command: readonly string[], cwd: string) => Promise<void>;
  readonly exists?: (path: string) => Promise<boolean>;
  readonly readJson?: (path: string) => Promise<unknown>;
  readonly readBytes?: (path: string) => Promise<Uint8Array>;
  readonly resetDestination?: (destination: string) => Promise<void>;
}

async function defaultRun(command: readonly string[], cwd: string): Promise<void> {
  const child = Bun.spawn([...command], { cwd, stdout: 'inherit', stderr: 'inherit' });
  if ((await child.exited) !== 0) throw new Error(`${command.join(' ')} failed`);
}

async function defaultReadJson(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, 'utf8'));
}

async function defaultResetDestination(destination: string): Promise<void> {
  await rm(destination, { recursive: true, force: true });
  await mkdir(destination, { recursive: true });
}

async function versionAt(
  root: string,
  directory: string,
  readJson: (path: string) => Promise<unknown>,
): Promise<string> {
  const manifest = await readJson(join(root, directory, 'package.json'));
  if (typeof manifest !== 'object' || manifest === null) {
    throw new Error(`${directory} manifest is invalid`);
  }
  const version = Reflect.get(manifest, 'version');
  if (typeof version !== 'string')
    throw new Error(`${directory} manifest has no version`);
  return version;
}

/**
 * Validate every selected package manifest and Darwin addon upfront, pack `core` first
 * when selected (so its prepack build satisfies `tui` without rebuilding core twice),
 * and build/pack remaining targets in parallel.
 */
export async function packReleaseTrain(
  options: PackReleaseTrainDependencies,
): Promise<void> {
  const { root } = options;
  const destination = options.destination ?? join(root, 'release-artifacts');
  const run = options.run ?? defaultRun;
  const exists = options.exists ?? ((path: string) => Bun.file(path).exists());
  const readJson = options.readJson ?? defaultReadJson;
  const readBytes = options.readBytes ?? ((path: string) => readFile(path));
  const resetDestination = options.resetDestination ?? defaultResetDestination;
  const train = options.train ?? (await readReleaseTrain(root));

  for (const release of train.releases) {
    const directory = packageDirectory(release.target);
    const version = await versionAt(root, directory, readJson);
    if (version !== release.version) {
      throw new Error(
        `release train selects ${release.target}@${release.version}, package is ${version}`,
      );
    }
    if (release.target === 'core') {
      for (const architecture of ['arm64', 'x64']) {
        if (
          !(await exists(
            join(root, 'packages/core/native', `darwin-${architecture}.node`),
          ))
        ) {
          throw new Error(
            `core release is missing validated Darwin ${architecture} binary`,
          );
        }
        // Apple refuses an image that has an unsigned program anywhere inside, also in this package.
        const guard = `native-guard/bin/owner-loss-guard-darwin-${architecture}`;
        const missing = missingInDarwinSignature(
          await readBytes(join(root, 'packages/core', guard)),
        );
        if (missing.length > 0) {
          throw new Error(
            `core release: ${guard} lacks ${missing.join(', ')}. Sign it on a Mac: ` +
              'bun --filter stitchkit sign:native-contained-files --identity "Developer ID Application: …"',
          );
        }
      }
    }
  }

  await resetDestination(destination);

  let coreBuilt = false;
  const coreRelease = train.releases.find((release) => release.target === 'core');
  if (coreRelease !== undefined) {
    // Core prepack owns build and checks; an explicit build here would repeat it.
    await run(
      ['bun', 'pm', 'pack', '--destination', destination],
      join(root, packageDirectory('core')),
    );
    // Prepack wrote the manifest; a core release publishes the digest of every Darwin addon.
    const published = NativeAssetManifestSchema.parse(
      await readJson(join(root, 'packages/core/native-assets.json')),
    );
    if (!published.assets.arm64 || !published.assets.x64) {
      throw new Error('core release manifest lacks a Darwin addon digest');
    }
    coreBuilt = true;
  }

  const remaining = train.releases.filter((release) => release.target !== 'core');
  const settled = await Promise.allSettled(
    remaining.map(async (release) => {
      const directory = packageDirectory(release.target);
      if (release.target === 'tui') {
        if (!coreBuilt) {
          await run(['bun', '--filter', 'stitchkit', 'build'], root);
        }
        await run(['bun', '--filter', 'stitchkit-tui', 'build'], root);
      } else {
        const { packageName } = RELEASE_TARGETS[release.target];
        await run(['bun', '--filter', packageName, 'build'], root);
      }
      await run(
        ['bun', 'pm', 'pack', '--destination', destination],
        join(root, directory),
      );
    }),
  );
  const firstRejection = settled.find((result) => result.status === 'rejected');
  if (firstRejection !== undefined) throw firstRejection.reason;
}

if (import.meta.main) {
  await packReleaseTrain({ root: join(import.meta.dir, '..') });
}
