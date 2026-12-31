import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { packReleaseTrain } from './pack-release-train';

const VALID_NATIVE_MANIFEST = {
  formatVersion: 2,
  loader: 'dist/internal/darwin-binding-loader.js',
  assets: {
    arm64: {
      path: 'native/darwin-arm64.node',
      sha256: 'a'.repeat(64),
      size: 1024,
    },
    x64: {
      path: 'native/darwin-x64.node',
      sha256: 'b'.repeat(64),
      size: 1024,
    },
  },
};

/** A module that is signed as a release asks; what it does is no matter here. */
const signed = async () =>
  readFileSync(join(import.meta.dir, '../packages/core/native/darwin-arm64.node'));

describe('packReleaseTrain', () => {
  test('packs core first regardless of manifest order, skips redundant core build for tui, and runs tui + create-stitchkit in parallel', async () => {
    const root = '/virtual/repo';
    const destination = join(root, 'release-artifacts');
    const events: string[] = [];
    let corePackFinished = false;
    let remainingInFlight = 0;
    let maxRemainingInFlight = 0;

    let tuiBuildStarted = false;
    let starterBuildStarted = false;
    let releaseOverlap: (() => void) | undefined;
    const overlapBarrier = new Promise<void>((resolve) => {
      releaseOverlap = resolve;
    });

    await packReleaseTrain({
      root,
      destination,
      train: {
        schemaVersion: 1,
        // Intentionally list tui and create-stitchkit BEFORE core.
        releases: [
          { target: 'tui', version: '0.2.0' },
          { target: 'create-stitchkit', version: '0.5.0' },
          { target: 'core', version: '0.139.0' },
        ],
      },
      exists: async () => true,
      readBytes: signed,
      resetDestination: async (dir) => {
        events.push(`reset:${dir}`);
      },
      readJson: async (path) => {
        if (path.endsWith('packages/core/package.json')) return { version: '0.139.0' };
        if (path.endsWith('packages/tui/package.json')) return { version: '0.2.0' };
        if (path.endsWith('packages/create-stitchkit/package.json'))
          return { version: '0.5.0' };
        if (path.endsWith('packages/core/native-assets.json'))
          return VALID_NATIVE_MANIFEST;
        throw new Error(`Unexpected readJson: ${path}`);
      },
      run: async (command, cwd) => {
        const label = `${cwd === root ? '.' : cwd.slice(root.length + 1)}:${command.join(' ')}`;
        events.push(label);

        if (cwd.endsWith('packages/core') && command[1] === 'pm') {
          await new Promise((resolve) => setTimeout(resolve, 10));
          corePackFinished = true;
          return;
        }

        // Neither tui nor create-stitchkit may start before core pack completes.
        expect(corePackFinished).toBe(true);

        if (command.includes('stitchkit-tui') || command.includes('create-stitchkit')) {
          remainingInFlight += 1;
          maxRemainingInFlight = Math.max(maxRemainingInFlight, remainingInFlight);
          if (command.includes('stitchkit-tui')) tuiBuildStarted = true;
          if (command.includes('create-stitchkit')) starterBuildStarted = true;
          if (tuiBuildStarted && starterBuildStarted) releaseOverlap?.();
          await overlapBarrier;
          remainingInFlight -= 1;
        }
      },
    });

    expect(events[0]).toBe(`reset:${destination}`);
    expect(events[1]).toBe(`packages/core:bun pm pack --destination ${destination}`);
    expect(events.some((event) => event.includes('bun --filter stitchkit build'))).toBe(
      false,
    );
    expect(events).toContain('.:bun --filter stitchkit-tui build');
    expect(events).toContain(`packages/tui:bun pm pack --destination ${destination}`);
    expect(events).toContain('.:bun --filter create-stitchkit build');
    expect(events).toContain(
      `packages/create-stitchkit:bun pm pack --destination ${destination}`,
    );
    expect(maxRemainingInFlight).toBe(2);
  });

  test('builds stitchkit before stitchkit-tui when core is not in the release train', async () => {
    const root = '/virtual/repo';
    const destination = join(root, 'release-artifacts');
    const commands: string[] = [];

    await packReleaseTrain({
      root,
      destination,
      train: {
        schemaVersion: 1,
        releases: [{ target: 'tui', version: '0.2.1' }],
      },
      exists: async () => false,
      resetDestination: async () => undefined,
      readJson: async (path) => {
        if (path.endsWith('packages/tui/package.json')) return { version: '0.2.1' };
        throw new Error(`Unexpected readJson: ${path}`);
      },
      run: async (command, cwd) => {
        commands.push(
          `${cwd === root ? '.' : cwd.slice(root.length + 1)}:${command.join(' ')}`,
        );
      },
    });

    expect(commands).toEqual([
      '.:bun --filter stitchkit build',
      '.:bun --filter stitchkit-tui build',
      `packages/tui:bun pm pack --destination ${destination}`,
    ]);
  });

  test('validates all manifests and Darwin binaries upfront before resetting destination or running commands', async () => {
    const root = '/virtual/repo';
    const ran: string[] = [];

    await expect(
      packReleaseTrain({
        root,
        train: {
          schemaVersion: 1,
          releases: [
            { target: 'core', version: '0.139.0' },
            { target: 'tui', version: '0.2.0' },
          ],
        },
        exists: async (path) => !path.endsWith('darwin-x64.node'),
        readBytes: signed,
        resetDestination: async () => {
          ran.push('reset');
        },
        readJson: async (path) => {
          if (path.endsWith('packages/core/package.json')) return { version: '0.139.0' };
          if (path.endsWith('packages/tui/package.json')) return { version: '0.2.0' };
          throw new Error(`Unexpected readJson: ${path}`);
        },
        run: async (command) => {
          ran.push(command.join(' '));
        },
      }),
    ).rejects.toThrow('core release is missing validated Darwin x64 binary');

    expect(ran).toEqual([]);
  });

  test('awaits sibling parallel pack builds to settle before rejecting when one target fails', async () => {
    const root = '/virtual/repo';
    let starterSettled = false;
    let releaseStarter: (() => void) | undefined;
    const starterGate = new Promise<void>((resolve) => {
      releaseStarter = resolve;
    });
    const tuiFailure = new Error('stitchkit-tui build failed');

    let rejected = false;
    const settled = packReleaseTrain({
      root,
      train: {
        schemaVersion: 1,
        releases: [
          { target: 'tui', version: '0.2.0' },
          { target: 'create-stitchkit', version: '0.5.0' },
        ],
      },
      exists: async () => true,
      readBytes: signed,
      resetDestination: async () => undefined,
      readJson: async (path) => {
        if (path.endsWith('packages/tui/package.json')) return { version: '0.2.0' };
        if (path.endsWith('packages/create-stitchkit/package.json'))
          return { version: '0.5.0' };
        throw new Error(`Unexpected readJson: ${path}`);
      },
      run: async (command) => {
        if (command.includes('stitchkit')) {
          await new Promise((resolve) => setTimeout(resolve, 10));
          throw tuiFailure;
        }
        if (command.includes('create-stitchkit')) {
          await starterGate;
          starterSettled = true;
        }
      },
    }).catch((error) => {
      rejected = true;
      return error;
    });

    await new Promise((resolve) => setTimeout(resolve, 35));
    expect(rejected).toBe(false);

    releaseStarter?.();
    const caught = await settled;
    expect(starterSettled).toBe(true);
    expect(caught).toBe(tuiFailure);
  });
});

test('packReleaseTrain refuses a core release whose guard for a Mac has no signature of a developer', async () => {
  const packed: string[] = [];
  const release = packReleaseTrain({
    root: '/virtual/repo',
    train: { schemaVersion: 1, releases: [{ target: 'core', version: '0.139.0' }] },
    exists: async () => true,
    readJson: async () => ({ version: '0.139.0' }),
    readBytes: async () => new Uint8Array(64),
    resetDestination: async (directory) => void packed.push(directory),
    run: async (command) => void packed.push(command.join(' ')),
  });
  await expect(release).rejects.toThrow(
    /owner-loss-guard-darwin-arm64 lacks a signature\. Sign it on a Mac/,
  );
  expect(packed).toEqual([]);
});
