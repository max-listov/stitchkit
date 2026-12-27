import { copyFile, lstat, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { binaryPlist } from './binary-plist';
import { dsStore, type FinderRecord } from './ds-store';

/**
 * How Finder shows a `.dmg` when a person opens it. A place is in points from the top left corner
 * below the title bar, and an icon stands there with its centre.
 */
export interface MacosDmgWindow {
  /** The whole window in points, with its title bar. */
  readonly size: { readonly width: number; readonly height: number };
  /** Where the app stands. */
  readonly app: { readonly x: number; readonly y: number };
  /** Where the link to Applications stands; required while the image has one. */
  readonly applications?: { readonly x: number; readonly y: number };
  /** The side of an icon in points, 16 to 512 (default: `128`). */
  readonly iconSize?: number;
  /**
   * Absolute path of a picture behind the icons, `.png`, `.jpg` or `.tiff`. For a sharp one on
   * every screen give a `.tiff` of both sizes, as `tiffutil -cathidpicheck` makes it. Without it
   * the window has the colour of the theme.
   */
  readonly background?: string;
}

type Place = MacosDmgWindow['app'];

const DEFAULT_ICON_SIZE = 128;
/** Where the window opens: its bottom left corner, from the bottom left one of the screen. */
const POSITION: Place = { x: 200, y: 240 };
const BACKGROUNDS = ['.png', '.jpg', '.jpeg', '.tif', '.tiff'];

/** What is wrong with the window, in one sentence, or `undefined`. */
export function dmgWindowProblem(
  window: MacosDmgWindow,
  hasApplications: boolean,
): string | undefined {
  const { size, iconSize = DEFAULT_ICON_SIZE, applications, background } = window;
  const isSide = (value: number) =>
    Number.isInteger(value) && value > 0 && value <= 10_000;
  if (!isSide(size.width) || !isSide(size.height))
    return 'window.size needs a width and a height in whole points';
  if (!Number.isInteger(iconSize) || iconSize < 16 || iconSize > 512)
    return 'window.iconSize is a whole number from 16 to 512';
  if (hasApplications && !applications)
    return 'window.applications says where the link to Applications stands';
  if (!hasApplications && applications)
    return 'window.applications has no icon: includeApplicationsSymlink is false';
  for (const [name, place] of Object.entries({ app: window.app, applications })) {
    const isInside =
      !place ||
      (isSide(place.x) &&
        isSide(place.y) &&
        place.x < size.width &&
        place.y < size.height);
    if (!isInside) return `window.${name} is outside the window`;
  }
  if (background !== undefined) {
    if (!background.startsWith('/')) return 'window.background is an absolute path';
    if (!BACKGROUNDS.includes(extname(background).toLowerCase()))
      return `window.background ends with ${BACKGROUNDS.join(', ')}`;
  }
  return undefined;
}

/** Text with its length before it, in a field of a fixed size. */
function fixedText(text: string, size: number): Buffer {
  const bytes = Buffer.alloc(size);
  // Whole letters only: a cut one would make the name unreadable.
  bytes[0] = bytes.write(text, 1, size - 1, 'utf8');
  return bytes;
}

function tagged(tag: number, value: Buffer): Buffer {
  const head = Buffer.alloc(4);
  head.writeInt16BE(tag, 0);
  head.writeUInt16BE(value.length, 2);
  return Buffer.concat([head, value, Buffer.alloc(value.length % 2)]);
}

function countedUtf16(text: string): Buffer {
  const count = Buffer.alloc(2);
  count.writeUInt16BE(text.length);
  return Buffer.concat([count, Buffer.from(text, 'utf16le').swap16()]);
}

const ROOT_FOLDER_ID = 2;
const NO_ID = 0xffff_ffff;

/**
 * The alias by which Finder finds the picture: an Alias Manager record of version 2.
 *
 * The image does not exist yet, so the record has no dates and no number of the file. Then macOS
 * looks for the file by the name of the volume and the path in it.
 */
function aliasOf(file: string, volumeName: string): Buffer {
  const fixed = Buffer.alloc(142);
  fixedText(volumeName, 28).copy(fixed, 2);
  fixed.write('H+', 34, 'latin1');
  fixed.writeUInt32BE(ROOT_FOLDER_ID, 38);
  fixedText(file, 64).copy(fixed, 42);
  fixed.writeUInt32BE(NO_ID, 106);
  // Neither end of the way between the alias and the file is known.
  fixed.writeInt16BE(-1, 122);
  fixed.writeInt16BE(-1, 124);
  const body = Buffer.concat([
    fixed,
    tagged(0, Buffer.from(volumeName, 'utf8')),
    tagged(2, Buffer.from(`${volumeName}:${file}`, 'utf8')),
    tagged(14, countedUtf16(file)),
    tagged(15, countedUtf16(volumeName)),
    tagged(18, Buffer.from(`/${file}`, 'utf8')),
    tagged(19, Buffer.from(`/Volumes/${volumeName}`, 'utf8')),
    tagged(-1, Buffer.alloc(0)),
  ]);
  const head = Buffer.alloc(8);
  head.writeUInt16BE(head.length + body.length, 4);
  head.writeUInt16BE(2, 6);
  return Buffer.concat([head, body]);
}

/** The `.DS_Store` of the image. */
export function dmgWindowStore(input: {
  window: MacosDmgWindow;
  volumeName: string;
  /** The names of the files in the image. */
  app: string;
  background?: string;
}): Buffer | undefined {
  const { window, volumeName, app, background } = input;
  const { size, iconSize = DEFAULT_ICON_SIZE } = window;
  const place = (file: string, { x, y }: Place): FinderRecord => {
    const blob = Buffer.alloc(16);
    [x, y, 0xffff_ffff, 0xffff_0000].forEach((value, index) => {
      blob.writeUInt32BE(value, index * 4);
    });
    return { file, code: 'Iloc', value: { blob } };
  };
  return dsStore([
    {
      file: '.',
      code: 'bwsp',
      value: {
        blob: binaryPlist({
          ContainerShowSidebar: false,
          PreviewPaneVisibility: false,
          ShowPathbar: false,
          ShowSidebar: false,
          ShowStatusBar: false,
          ShowTabView: false,
          ShowToolbar: false,
          WindowBounds: `{{${POSITION.x}, ${POSITION.y}}, {${size.width}, ${size.height}}}`,
        }),
      },
    },
    {
      file: '.',
      code: 'icvp',
      value: {
        blob: binaryPlist({
          viewOptionsVersion: 1,
          arrangeBy: 'none',
          backgroundType: background ? 2 : 0,
          backgroundColorRed: 1,
          backgroundColorGreen: 1,
          backgroundColorBlue: 1,
          ...(background && { backgroundImageAlias: aliasOf(background, volumeName) }),
          gridOffsetX: 0,
          gridOffsetY: 0,
          gridSpacing: 100,
          iconSize,
          labelOnBottom: true,
          scrollPositionX: 0,
          scrollPositionY: 0,
          showIconPreview: false,
          showItemInfo: false,
          textSize: 13,
        }),
      },
    },
    { file: '.', code: 'icvl', value: { type: 'icnv' } },
    { file: '.', code: 'vSrn', value: { long: 1 } },
    place(app, window.app),
    ...(window.applications ? [place('Applications', window.applications)] : []),
  ]);
}

/** Puts the look of the window into the folder the image is made of. */
export async function stageDmgWindow(input: {
  window: MacosDmgWindow;
  stageDir: string;
  volumeName: string;
  app: string;
}): Promise<void> {
  const { window, stageDir, volumeName, app } = input;
  const picture = window.background;
  const background = picture && `.background${extname(picture).toLowerCase()}`;
  if (picture && background) {
    if (!(await lstat(picture)).isFile())
      throw new Error(`window.background is not a file: ${picture}`);
    await copyFile(picture, join(stageDir, background));
  }
  const store = dmgWindowStore({
    window,
    volumeName,
    app,
    ...(background && { background }),
  });
  if (!store) throw new Error('The names in the image are too long for its window');
  await writeFile(join(stageDir, '.DS_Store'), store);
}
