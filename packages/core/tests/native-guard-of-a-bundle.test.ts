/**
 * A host built into one file does not have the package around its module. It still starts commands
 * through the native owner-loss guard of the package installed beside it, and says so when it cannot.
 * The country database of the package is found the same way.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  nativeOwnerLossGuardBinaryPath,
  OWNER_LOSS_GUARD_ENV,
} from '../src/process/native-guard';
import { trackProcess } from './support/process-reaper';

const PACKAGE = join(import.meta.dir, '..');
const GUARD = `owner-loss-guard-linux-${process.arch}`;

/**
 * What the parent of a guarded command is, asked by the command itself, twice in one host. The bundle is
 * started again as the guard where there is no native one, so it asks first whether it is the guard.
 */
const HOST = `
import { bootstrapPackageProcess } from ${JSON.stringify(join(PACKAGE, 'src/process/bootstrap.ts'))};
import { runNativeCommand } from ${JSON.stringify(join(PACKAGE, 'src/entrypoints/process.ts'))};
if (!bootstrapPackageProcess()) {
  for (const _ of [1, 2]) {
    const { stdout } = await runNativeCommand({
      executable: '/bin/sh',
      args: ['-c', 'readlink /proc/$PPID/exe'],
      ownerLoss: 'terminate',
      timeoutMs: 20_000,
      capture: true,
      maxOutputBytes: 4_096,
      stop: { target: 'group', graceMs: 0 },
    });
    process.stdout.write(stdout);
  }
}
`;

describe.skipIf(process.platform !== 'linux')('a host built into one file', () => {
  let root: string;
  let bundle: Uint8Array;

  beforeAll(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'stitchkit-bundled-guard-')));
    const source = join(root, 'host.ts');
    await Bun.write(source, HOST);
    const built = await Bun.build({ entrypoints: [source], target: 'bun' });
    const [output] = built.outputs;
    if (!output) throw new Error('no bundle');
    bundle = new Uint8Array(await output.arrayBuffer());
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  /** An application of a workspace: its bundle lies in a package, the dependencies at the root. */
  async function application(name: string, installed: boolean): Promise<string> {
    const app = join(root, name);
    const entry = join(app, 'packages/backend/dist/index.js');
    await Bun.write(entry, bundle);
    if (installed) {
      const guards = join(app, 'node_modules/stitchkit/native-guard');
      mkdirSync(guards, { recursive: true });
      cpSync(join(PACKAGE, 'native-guard/bin'), join(guards, 'bin'), { recursive: true });
    }
    return entry;
  }

  async function run(entry: string, guard?: string) {
    const { [OWNER_LOSS_GUARD_ENV]: _own, ...env } = process.env;
    const child = Bun.spawn([process.execPath, entry], {
      env: { ...env, ...(guard !== undefined && { [OWNER_LOSS_GUARD_ENV]: guard }) },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    trackProcess(child.pid);
    const [out, err] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect({ code: await child.exited, ...(child.exitCode && { err }) }).toEqual({
      code: 0,
    });
    return { parents: out.trim().split('\n'), err };
  }

  test('starts commands through the guard of the package installed beside it', async () => {
    const entry = await application('installed', true);
    const { parents, err } = await run(entry);
    const guard = join(root, 'installed/node_modules/stitchkit/native-guard/bin', GUARD);
    expect(parents).toEqual([guard, guard]);
    expect(err).toBe('');
  });

  test('says once that it starts itself in place of the guard, and how to name one', async () => {
    const entry = await application('alone', false);
    const { parents, err } = await run(entry);
    const self = realpathSync(process.execPath);
    expect(parents).toEqual([self, self]);
    expect(err.split(entry)).toHaveLength(2);
    expect(err).toContain(OWNER_LOSS_GUARD_ENV);
    expect(err).toContain(`native-guard/bin/${GUARD}`);

    const named = nativeOwnerLossGuardBinaryPath();
    if (!named) throw new Error('no guard of this package');
    const quiet = await run(entry, named);
    expect(quiet.parents).toEqual([named, named]);
    expect(quiet.err).toBe('');
  });

  test('finds the country database of the package installed beside it', async () => {
    const source = join(root, 'country.ts');
    const geo = join(PACKAGE, 'src/geo/server-country.ts');
    await Bun.write(
      source,
      `import { serverCountryDatabasePath } from ${JSON.stringify(geo)};\nprocess.stdout.write(String(serverCountryDatabasePath()));\n`,
    );
    const built = await Bun.build({ entrypoints: [source], target: 'bun' });
    const [output] = built.outputs;
    if (!output) throw new Error('no bundle');
    const asked = async (app: string) => {
      const entry = join(root, app, 'packages/backend/dist/country.js');
      await Bun.write(entry, output);
      const child = Bun.spawn([process.execPath, entry], { stdout: 'pipe' });
      trackProcess(child.pid);
      return new Response(child.stdout).text();
    };
    const database = join(
      root,
      'geo/node_modules/stitchkit/geo-data/server-country.mmdb.gz',
    );
    await Bun.write(database, 'a database');
    expect(await asked('geo')).toBe(database);
    expect(await asked('no-geo')).toBe('undefined');
  });

  test('says that the guard it was given cannot be started', async () => {
    const entry = await application('mistaken', true);
    const missing = join(root, 'no-such-guard');
    const { parents, err } = await run(entry, missing);
    expect(parents).toHaveLength(2);
    expect(err.split(missing)).toHaveLength(2);
  });
});
