/** The window of a disk image: what is laid into it, and the bytes Finder reads. → ADR 0403 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildSignedDmg,
  CODESIGN_PATH,
  HDIUTIL_PATH,
  type MacosCommandRunner,
  type MacosDmgWindow,
} from '../src/entrypoints/service-host/macos';

const IDENTITY = '0123456789ABCDEF0123456789ABCDEF01234567';
const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

/** Builds an image with a Mac that only looks at the folder the image is made of. */
async function imageWith(
  window: MacosDmgWindow | undefined,
  options: { volumeName?: string; app?: string; applications?: boolean } = {},
): Promise<Map<string, Buffer>> {
  const root = await mkdtemp(join(tmpdir(), 'stitchkit-dmg-window-'));
  roots.push(root);
  const appPath = join(root, options.app ?? 'Example.app');
  await mkdir(join(appPath, 'Contents/MacOS'), { recursive: true });
  const files = new Map<string, Buffer>();
  const runner: MacosCommandRunner = {
    async runCommand(command, args) {
      if (command === HDIUTIL_PATH) {
        const stage = args[args.indexOf('-srcfolder') + 1] ?? '';
        for (const entry of await readdir(stage, { withFileTypes: true }))
          files.set(
            entry.name,
            entry.isFile() ? await readFile(join(stage, entry.name)) : Buffer.alloc(0),
          );
        await writeFile(args.at(-1) ?? '', 'image');
      }
      const isDetails = command === CODESIGN_PATH && args[0] === '-dvvv';
      const details = [
        'Identifier=example',
        'CDHash=abcdef0123456789abcdef0123456789abcdef01',
        'Signature size=9024',
        'Authority=Developer ID Application: Example Corp (A1B2C3D4E5)',
        'Authority=Developer ID Certification Authority',
        'Authority=Apple Root CA',
        'TeamIdentifier=A1B2C3D4E5',
      ].join('\n');
      return {
        exitCode: 0,
        stdout: `  1) ${IDENTITY} "Developer ID Application: Example Corp (A1B2C3D4E5)"\n`,
        stderr: isDetails ? details : '',
      };
    },
  };
  await buildSignedDmg({
    appPath,
    outputPath: join(root, 'Example.dmg'),
    signingIdentity: IDENTITY,
    ...(options.volumeName && { volumeName: options.volumeName }),
    ...(options.applications === false && { includeApplicationsSymlink: false }),
    ...(window && { window }),
    runner,
  });
  return files;
}

/** The records of a `.DS_Store`, found as Finder finds them: header, block list, tree, page. */
function recordsOf(file: Buffer): Map<string, Buffer> {
  expect(file.toString('latin1', 4, 8)).toBe('Bud1');
  const space = file.subarray(4);
  const root = space.readUInt32BE(4);
  const block = (index: number) => {
    const address = space.readUInt32BE(root + 8 + index * 4);
    return space.subarray(address & ~31, (address & ~31) + 2 ** (address & 31));
  };
  const names = root + 8 + 256 * 4;
  expect(space.toString('latin1', names + 5, names + 9)).toBe('DSDB');
  const page = block(block(space.readUInt32BE(names + 9)).readUInt32BE(0));
  const records = new Map<string, Buffer>();
  let at = 8;
  for (let left = page.readUInt32BE(4); left > 0; left--) {
    const letters = page.readUInt32BE(at);
    const name = Buffer.from(page.subarray(at + 4, at + 4 + letters * 2)).swap16();
    at += 4 + letters * 2;
    const code = page.toString('latin1', at, at + 4);
    const isBlob = page.toString('latin1', at + 4, at + 8) === 'blob';
    const length = isBlob ? page.readUInt32BE(at + 8) : 4;
    at += isBlob ? 12 : 8;
    records.set(`${name.toString('utf16le')} ${code}`, page.subarray(at, at + length));
    at += length;
  }
  return records;
}

const window: MacosDmgWindow = {
  size: { width: 640, height: 428 },
  app: { x: 170, y: 200 },
  applications: { x: 470, y: 200 },
};

async function pictureNamed(name: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'stitchkit-dmg-picture-'));
  roots.push(root);
  await writeFile(join(root, name), 'picture');
  return join(root, name);
}

describe('the window of a disk image', () => {
  test('has the size, the places of the icons and the picture', async () => {
    const background = await pictureNamed('Back Ground.TIFF');
    const files = await imageWith(
      { ...window, iconSize: 96, background },
      { volumeName: 'Beispiel für alle' },
    );
    expect([...files.keys()].toSorted()).toEqual([
      '.DS_Store',
      '.background.tiff',
      'Applications',
      'Example.app',
    ]);
    expect(files.get('.background.tiff')?.toString()).toBe('picture');

    const records = recordsOf(files.get('.DS_Store') ?? Buffer.alloc(0));
    expect([...records.keys()]).toEqual([
      '. bwsp',
      '. icvl',
      '. icvp',
      '. vSrn',
      'Applications Iloc',
      'Example.app Iloc',
    ]);
    const place = (name: string) => {
      const record = records.get(`${name} Iloc`);
      return [record?.readUInt32BE(0), record?.readUInt32BE(4)];
    };
    expect(place('Example.app')).toEqual([170, 200]);
    expect(place('Applications')).toEqual([470, 200]);
    expect(records.get('. bwsp')?.toString('latin1')).toContain(
      '{{200, 240}, {640, 428}}',
    );
    const look = records.get('. icvp') ?? Buffer.alloc(0);
    const side = Buffer.alloc(9, 0x23);
    side.writeDoubleBE(96, 1);
    expect(look.includes(side)).toBe(true);
    expect(look.toString('utf8')).toContain('/Volumes/Beispiel für alle');
    expect(look.toString('utf8')).toContain('/.background.tiff');
  });

  test('has no picture and no link unless they are asked for', async () => {
    const { applications: _none, ...alone } = window;
    const files = await imageWith(alone, { applications: false });
    expect([...files.keys()].toSorted()).toEqual(['.DS_Store', 'Example.app']);
    const records = recordsOf(files.get('.DS_Store') ?? Buffer.alloc(0));
    expect(records.has('Applications Iloc')).toBe(false);
    expect(records.get('. icvp')?.includes('backgroundImageAlias')).toBe(false);
  });

  test('is left to Finder when nobody describes it', async () => {
    expect([...(await imageWith(undefined)).keys()].toSorted()).toEqual([
      'Applications',
      'Example.app',
    ]);
  });

  test('is refused before anything is built when it cannot be shown', async () => {
    const { applications: _none, ...alone } = window;
    const refused: [MacosDmgWindow, string][] = [
      [{ ...window, size: { width: 0, height: 428 } }, 'window.size'],
      [{ ...window, iconSize: 8 }, 'window.iconSize'],
      [{ ...window, app: { x: 700, y: 200 } }, 'window.app is outside'],
      [{ ...window, applications: { x: 470, y: 1.5 } }, 'window.applications is outside'],
      [alone, 'window.applications says where'],
      [{ ...window, background: 'picture.png' }, 'an absolute path'],
      [{ ...window, background: '/picture.svg' }, 'window.background ends with'],
    ];
    for (const [wrong, words] of refused)
      await expect(imageWith(wrong)).rejects.toThrow(words);
    await expect(imageWith(window, { applications: false })).rejects.toThrow(
      'includeApplicationsSymlink is false',
    );
    await expect(
      imageWith({ ...window, background: '/nowhere/picture.png' }),
    ).rejects.toMatchObject({ code: 'STAGING_FAILED' });
  });

  test('holds the longest names that macOS takes', async () => {
    const wide = { ...window, background: await pictureNamed('picture.png') };
    const longest = { volumeName: 'ü'.repeat(127), app: `${'a'.repeat(251)}.app` };
    expect((await imageWith(wide, longest)).has('.DS_Store')).toBe(true);
  });
});
