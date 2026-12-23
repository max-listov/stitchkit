/** Drawing an SVG into a PNG that keeps its transparent parts, and the check that it did. */
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import {
  type MacosCommandOptions,
  type MacosCommandRunner,
  OSASCRIPT_PATH,
} from './runner';

/**
 * Draws with AppKit, which every Mac has. `qlmanage` draws a page: it fills what is transparent
 * with white, and the system then puts the opaque picture on a white tile of its own.
 */
const DRAW_SVG = `ObjC.import('AppKit');
function run(argv) {
  const side = Number(argv[2]);
  const image = $.NSImage.alloc.initWithContentsOfFile(argv[0]);
  if (image.isNil()) throw new Error('AppKit cannot read this SVG');
  const bitmap = $.NSBitmapImageRep.alloc.initWithBitmapDataPlanesPixelsWidePixelsHighBitsPerSampleSamplesPerPixelHasAlphaIsPlanarColorSpaceNameBytesPerRowBitsPerPixel(
    null, side, side, 8, 4, true, false, $.NSCalibratedRGBColorSpace, 0, 0);
  if (bitmap.isNil()) throw new Error('AppKit gave no bitmap');
  $.NSGraphicsContext.saveGraphicsState;
  $.NSGraphicsContext.setCurrentContext($.NSGraphicsContext.graphicsContextWithBitmapImageRep(bitmap));
  // The whole picture in its own proportions, in the middle of the square.
  const size = image.size;
  if (!(size.width > 0 && size.height > 0)) throw new Error('This SVG has no size');
  const scale = side / Math.max(size.width, size.height);
  const width = size.width * scale;
  const height = size.height * scale;
  image.drawInRectFromRectOperationFraction(
    $.NSMakeRect((side - width) / 2, (side - height) / 2, width, height), $.NSZeroRect, $.NSCompositingOperationSourceOver, 1);
  $.NSGraphicsContext.restoreGraphicsState;
  const png = bitmap.representationUsingTypeProperties(
    $.NSBitmapImageFileTypePNG, $.NSDictionary.dictionary);
  if (!png.writeToFileAtomically(argv[1], true)) throw new Error('The PNG was not written');
}`;

/** Draws `svg` at `sizePx × sizePx`; answers what the system said when it could not. */
export async function drawSvgWithAppKit(input: {
  readonly svg: string;
  readonly sizePx: number;
  readonly outPngPath: string;
  readonly workDirectory: string;
  readonly runner: MacosCommandRunner;
  readonly options?: MacosCommandOptions;
}): Promise<string | undefined> {
  const svgPath = join(input.workDirectory, 'icon.svg');
  await writeFile(svgPath, input.svg, 'utf8');
  const { exitCode, stderr } = await input.runner.runCommand(
    OSASCRIPT_PATH,
    ['-l', 'JavaScript', '-e', DRAW_SVG, svgPath, input.outPngPath, String(input.sizePx)],
    input.options,
  );
  return exitCode === 0 ? undefined : `exit ${exitCode}: ${stderr.trim()}`;
}

const SIGNATURE_BYTES = 8;
const GREY = 0;
const RGB = 2;
const PALETTE = 3;
const GREY_ALPHA = 4;
const RGBA = 6;

interface PngPixels {
  readonly width: number;
  readonly height: number;
  readonly depth: number;
  readonly colour: number;
  readonly interlaced: boolean;
  /** The rows as the file has them: a byte that names the filter, then the filtered samples. */
  readonly rows: Uint8Array;
  readonly transparency: Uint8Array | undefined;
}

function readPng(png: Uint8Array): PngPixels | undefined {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  let header: Uint8Array | undefined;
  let transparency: Uint8Array | undefined;
  const data: Uint8Array[] = [];
  for (let at = SIGNATURE_BYTES; at + 12 <= png.byteLength; ) {
    const length = view.getUint32(at);
    const type = String.fromCharCode(...png.subarray(at + 4, at + 8));
    const body = png.subarray(at + 8, at + 8 + length);
    if (type === 'IHDR') header = body;
    else if (type === 'tRNS') transparency = body;
    else if (type === 'IDAT') data.push(body);
    at += 12 + length;
  }
  if (header === undefined || header.byteLength < 13) return undefined;
  const sizes = new DataView(header.buffer, header.byteOffset, header.byteLength);
  try {
    return {
      width: sizes.getUint32(0),
      height: sizes.getUint32(4),
      depth: header[8] ?? 0,
      colour: header[9] ?? -1,
      interlaced: header[12] !== 0,
      rows: inflateSync(Buffer.concat(data)),
      transparency,
    };
  } catch {
    return undefined;
  }
}

/** Bytes of one pixel and of its opacity, for the two kinds of picture that keep one. */
function opacityLayout({ colour, depth }: PngPixels) {
  const sample = depth === 16 ? 2 : 1;
  if (colour === RGBA) return { pixel: 4 * sample, offset: 3 * sample, sample };
  if (colour === GREY_ALPHA) return { pixel: 2 * sample, offset: sample, sample };
  return undefined;
}

/** What a palette says of its entry `index`; an entry it says nothing of is opaque. */
const paletteOpacity = ({ transparency }: PngPixels, index: number) =>
  transparency?.[index] ?? 255;

/**
 * The opacity of the top left pixel, 0–255, or `undefined` for bytes that are no PNG.
 *
 * Every filter of the format leaves the first pixel of the first row as it is, because it has no
 * neighbour to be predicted from. So one pixel needs no decoder.
 */
export function cornerOpacity(png: Uint8Array): number | undefined {
  const pixels = readPng(png);
  if (!pixels) return undefined;
  const { colour, depth, rows } = pixels;
  const layout = opacityLayout(pixels);
  // The first byte of a row names its filter. Of 16 bits the high eight are enough.
  if (layout) return rows[1 + layout.offset];
  if (colour === PALETTE) {
    const first = rows[1];
    return first === undefined ? undefined : paletteOpacity(pixels, first >> (8 - depth));
  }
  // One colour may be declared transparent; an icon drawn that way has no smooth edge.
  return colour === RGB || colour === GREY ? 255 : undefined;
}

/**
 * Whether every pixel is fully transparent, for the two kinds of picture with an opacity channel;
 * those are what a rasterizer writes.
 *
 * A filter predicts a sample from the same sample of its neighbours. So the opacity is zero
 * everywhere exactly when every filtered opacity byte is zero, and no row has to be decoded.
 */
export function isBlankPicture(png: Uint8Array): boolean {
  const pixels = readPng(png);
  const layout = pixels && opacityLayout(pixels);
  // The passes of an interlaced picture have rows of other lengths.
  if (!layout || pixels.interlaced) return false;
  const { width, height, rows } = pixels;
  const rowBytes = 1 + width * layout.pixel;
  for (let row = 0; row < height; row += 1) {
    const first = row * rowBytes + 1 + layout.offset;
    for (let at = first; at < (row + 1) * rowBytes; at += layout.pixel)
      if (rows[at] !== 0 || (layout.sample === 2 && rows[at + 1] !== 0)) return false;
  }
  return true;
}
