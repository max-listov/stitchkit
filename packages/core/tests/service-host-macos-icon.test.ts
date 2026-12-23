import { describe, expect, test } from 'bun:test';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import {
  APPLE_ICON_CANVAS_PX,
  APPLE_ICON_INSET_PX,
  APPLE_ICON_TILE_PX,
  APPLE_ICONSET_SLOTS,
  assertSafeSvg,
  assertValidIcnsBytes,
  generateAppIconIcns,
  ICONUTIL_PATH,
  type MacosCommandRunner,
  MacosIconError,
  OSASCRIPT_PATH,
  renderAppleSquircleSvg,
  SIPS_PATH,
} from '../src/entrypoints/service-host/macos';
import { isBlankPicture } from '../src/service-host/macos/icon-raster';

const VALID_PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00,
]);
function pngOf(picture: {
  width: number;
  height: number;
  colour: number;
  depth?: number;
  trns?: readonly number[];
  /** Every row begins with the byte that names its filter. */
  rows: readonly number[];
}) {
  const chunk = (type: string, body: Uint8Array) => {
    const bytes = new Uint8Array(12 + body.length);
    new DataView(bytes.buffer).setUint32(0, body.length);
    bytes.set(new TextEncoder().encode(type), 4);
    bytes.set(body, 8);
    return bytes;
  };
  const header = new Uint8Array(13);
  new DataView(header.buffer).setUint32(0, picture.width);
  new DataView(header.buffer).setUint32(4, picture.height);
  header.set([picture.depth ?? 8, picture.colour], 8);
  return new Uint8Array(
    Buffer.concat([
      VALID_PNG_BYTES.subarray(0, 8),
      chunk('IHDR', header),
      ...(picture.trns ? [chunk('tRNS', new Uint8Array(picture.trns))] : []),
      chunk('IDAT', deflateSync(new Uint8Array(picture.rows))),
      chunk('IEND', new Uint8Array()),
    ]),
  );
}
/** One row of pixels of the given colour type. */
const pixelRow = (
  colour: number,
  samples: readonly number[],
  { width = 1, ...options }: { depth?: number; trns?: number[]; width?: number } = {},
) => pngOf({ width, height: 1, colour, rows: [0, ...samples], ...options });
const BLANK_PNG = pixelRow(6, [0, 0, 0, 0]);
/** A transparent corner, then something to see. */
const DRAWN_PNG = pixelRow(6, [0, 0, 0, 0, 0, 0, 0, 255], { width: 2 });
const WHITE_PNG = pixelRow(6, [255, 255, 255, 255]);

const VALID_JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);

function createFakeIcnsBytes(): Uint8Array {
  const bytes = new Uint8Array(16);
  bytes.set([0x69, 0x63, 0x6e, 0x73], 0); // 'icns'
  new DataView(bytes.buffer).setUint32(4, 16, false);
  return bytes;
}

describe('service-host/macos Apple squircle icon generation', () => {
  test('exposes Apple 1024/824/100 grid constants and all 10 .iconset slots', () => {
    expect(APPLE_ICON_CANVAS_PX).toBe(1024);
    expect(APPLE_ICON_TILE_PX).toBe(824);
    expect(APPLE_ICON_INSET_PX).toBe(100);
    expect(APPLE_ICONSET_SLOTS).toHaveLength(10);
    expect(APPLE_ICONSET_SLOTS.map((slot) => slot.filename)).toContain(
      'icon_512x512@2x.png',
    );
  });

  test('assertSafeSvg uses strict allowlist blocking XXE, entity-obfuscated hrefs, namespaced scripts, data:image/svg+xml, onload=, @import, and xml-stylesheet', () => {
    const maliciousSvgs = [
      '<!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><svg>&xxe;</svg>',
      '<svg><!ENTITY foo "bar"></svg>',
      '<?xml-stylesheet type="text/css" href="https://evil.example/a.css"?><svg/>',
      '<svg><script>alert(1)</script></svg>',
      '<svg xmlns:svg="http://www.w3.org/2000/svg"><svg:script>alert(1)</svg:script></svg>',
      '<svg><svg:foreignObject><body/></svg:foreignObject></svg>',
      '<svg onload="alert(1)"><circle cx="5" cy="5" r="4"/></svg>',
      '<svg><style>@import url("https://evil.example/x.css");</style></svg>',
      '<svg><image href="file:///etc/passwd" /></svg>',
      '<svg><image href="&#x66;ile:///etc/passwd" /></svg>',
      '<svg><image x:href="file:///etc/passwd" /></svg>',
      '<svg><image xlink:href="https://evil.example/a.png" /></svg>',
      '<svg><image href="//evil.example/a.png" /></svg>',
      '<svg><image href="/etc/passwd" /></svg>',
      '<svg><image href="data:image/svg+xml;base64,PHN2Zy8+" /></svg>',
      '<svg><rect style="fill:url(http://evil.example/x)" /></svg>',
      '<svg><rect style="fill:url(data:image/png;base64,AAAA)" /></svg>',
      '<html><body>not svg</body></html>',
    ];
    for (const svg of maliciousSvgs) {
      expect(() => assertSafeSvg(svg)).toThrow(MacosIconError);
    }
    expect(() =>
      assertSafeSvg(
        '<svg xmlns="http://www.w3.org/2000/svg"><defs><clipPath id="clip1"><rect width="10" height="10"/></clipPath></defs><g clip-path="url(#clip1)"><use href="#clip1"/><image href="data:image/png;base64,iVBORw0KGgo="/></g></svg>',
      ),
    ).not.toThrow();
  });

  test('renderAppleSquircleSvg wraps SVG and JPEG in 824x824 clipPath, passes assertSafeSvg, and rejects unsafe colors', () => {
    const fromSvg = renderAppleSquircleSvg({
      innerSvg: '<svg viewBox="0 0 100 100"><rect width="100" height="100"/></svg>',
      backgroundColor: '#0f172a',
    });
    expect(fromSvg).toContain('width="1024" height="1024"');
    expect(fromSvg).toContain('x="100" y="100" width="824" height="824"');
    expect(fromSvg).toContain('fill="#0f172a"');
    expect(fromSvg).toContain('<svg x="100" y="100" width="824" height="824">');
    expect(() => assertSafeSvg(fromSvg)).not.toThrow();

    const fromJpeg = renderAppleSquircleSvg({
      embeddedImage: { mime: 'image/jpeg', bytes: VALID_JPEG_BYTES },
    });
    expect(fromJpeg).toContain('data:image/jpeg;base64,');
    expect(() => assertSafeSvg(fromJpeg)).not.toThrow();

    expect(() =>
      renderAppleSquircleSvg({
        innerSvg: '<svg/>',
        backgroundColor: '" onclick="evil()',
      }),
    ).toThrow(MacosIconError);
  });

  test('assertValidIcnsBytes accepts valid icns header and rejects corrupted magic or length', () => {
    expect(() => assertValidIcnsBytes(createFakeIcnsBytes())).not.toThrow();
    expect(() => assertValidIcnsBytes(new Uint8Array([0x00, 0x01, 0x02, 0x03]))).toThrow(
      MacosIconError,
    );
    const badLen = createFakeIcnsBytes();
    new DataView(badLen.buffer).setUint32(4, 9999, false);
    expect(() => assertValidIcnsBytes(badLen)).toThrow(MacosIconError);
  });

  test('generateAppIconIcns builds all 10 iconset sizes, verifies icns magic, writes output, and cleans staging even on failure', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'stitchkit-macos-icon-test-'));
    try {
      const outputPath = join(dir, 'AppIcon.icns');
      const sipsCalls: Array<readonly string[]> = [];
      const observedTimeouts: Array<number | undefined> = [];
      let iconutilCalled = false;
      const rasterized: Array<{ svg: string; sizePx: number }> = [];

      const runner: MacosCommandRunner = {
        async runCommand(exe, args, opts) {
          observedTimeouts.push(opts?.timeoutMs);
          if (exe === SIPS_PATH) {
            sipsCalls.push(args);
            const outIdx = args.indexOf('--out');
            const outPath = args[outIdx + 1] ?? '';
            await writeFile(outPath, VALID_PNG_BYTES);
            return { exitCode: 0, stdout: '', stderr: '' };
          }
          if (exe === ICONUTIL_PATH) {
            iconutilCalled = true;
            const outIdx = args.indexOf('-o');
            const outPath = args[outIdx + 1] ?? '';
            await writeFile(outPath, createFakeIcnsBytes());
            return { exitCode: 0, stdout: '', stderr: '' };
          }
          return { exitCode: 1, stdout: '', stderr: 'unexpected' };
        },
      };

      const result = await generateAppIconIcns({
        source: {
          kind: 'svg',
          svg: '<svg xmlns="http://www.w3.org/2000/svg"><circle cx="10" cy="10" r="8"/></svg>',
          backgroundColor: '#111827',
        },
        outputPath,
        timeoutMs: 9_876,
        runner,
        async rasterizeSvg(svg, sizePx, outPngPath) {
          rasterized.push({ svg, sizePx });
          await writeFile(outPngPath, DRAWN_PNG);
        },
      });

      // The artwork by itself, then the tile with the picture of it: an SVG inside an SVG is what
      // AppKit leaves out without a word.
      expect(rasterized.map(({ sizePx }) => sizePx)).toEqual([824, 1024]);
      expect(rasterized[0]?.svg).toContain('<circle');
      expect(rasterized[1]?.svg).toContain('clipPath id="apple-squircle"');
      expect(rasterized[1]?.svg).toContain(Buffer.from(DRAWN_PNG).toString('base64'));
      expect(rasterized[1]?.svg).not.toContain('<circle');
      expect(sipsCalls).toHaveLength(10);
      expect(observedTimeouts.every((t) => t === 9_876)).toBe(true);
      expect(iconutilCalled).toBe(true);
      expect(result.byteLength).toBe(16);
      expect(Array.from(await readFile(outputPath))).toEqual(
        Array.from(createFakeIcnsBytes()),
      );
      expect(await readdir(dir)).toEqual(['AppIcon.icns']);

      // PNG without squircle frame skips rasterizeSvg
      let rasterCalled = false;
      const pngResult = await generateAppIconIcns({
        source: { kind: 'png', bytes: VALID_PNG_BYTES, applySquircleFrame: false },
        outputPath,
        runner,
        async rasterizeSvg() {
          rasterCalled = true;
        },
      });
      expect(rasterCalled).toBe(false);
      expect(pngResult.byteLength).toBe(16);

      // Without a rasterizer of its own the SVG is drawn by AppKit, transparent parts included.
      const drawn: Array<{ exe: string; args: readonly string[] }> = [];
      const appKitRunner: MacosCommandRunner = {
        async runCommand(exe, args) {
          drawn.push({ exe, args });
          if (exe === OSASCRIPT_PATH) await writeFile(args.at(-2) ?? '', DRAWN_PNG);
          else if (exe === SIPS_PATH)
            await writeFile(args[args.indexOf('--out') + 1] ?? '', VALID_PNG_BYTES);
          else await writeFile(args[args.indexOf('-o') + 1] ?? '', createFakeIcnsBytes());
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      };
      await generateAppIconIcns({
        source: {
          kind: 'svg',
          svg: '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>',
        },
        outputPath,
        runner: appKitRunner,
      });
      expect(drawn.slice(0, 2).map(({ exe, args }) => [exe, args.at(-1)])).toEqual([
        [OSASCRIPT_PATH, '824'],
        [OSASCRIPT_PATH, '1024'],
      ]);
      expect(drawn.filter(({ exe }) => exe === SIPS_PATH)).toHaveLength(10);

      // Corrupted icns output fails with INVALID_ICNS and still cleans up staging dir
      const badIconutilRunner: MacosCommandRunner = {
        async runCommand(exe, args) {
          if (exe === SIPS_PATH) {
            const outPath = args[args.indexOf('--out') + 1] ?? '';
            await writeFile(outPath, VALID_PNG_BYTES);
            return { exitCode: 0, stdout: '', stderr: '' };
          }
          const outPath = args[args.indexOf('-o') + 1] ?? '';
          await writeFile(outPath, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      };
      await expect(
        generateAppIconIcns({
          source: { kind: 'jpeg', bytes: VALID_JPEG_BYTES },
          outputPath,
          runner: badIconutilRunner,
          async rasterizeSvg(_svg, _px, outPngPath) {
            await writeFile(outPngPath, DRAWN_PNG);
          },
        }),
      ).rejects.toMatchObject({ code: 'INVALID_ICNS' });
      expect(await readdir(dir)).toEqual(['AppIcon.icns']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('a tile whose corners were filled is refused, by whichever rasterizer', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'stitchkit-macos-icon-test-'));
    const build = (png: Uint8Array, applySquircleFrame = true) =>
      generateAppIconIcns({
        source: {
          kind: 'svg',
          svg: '<svg xmlns="http://www.w3.org/2000/svg"/>',
          applySquircleFrame,
        },
        outputPath: join(dir, 'AppIcon.icns'),
        rasterizeSvg: (_svg, _size, path) => writeFile(path, png),
        runner: {
          async runCommand(exe, args) {
            const out = args[args.indexOf(exe === SIPS_PATH ? '--out' : '-o') + 1] ?? '';
            await writeFile(out, exe === SIPS_PATH ? png : createFakeIcnsBytes());
            return { exitCode: 0, stdout: '', stderr: '' };
          },
        },
      });
    const opaque = { code: 'OPAQUE_CORNERS' };
    try {
      await expect(build(WHITE_PNG)).rejects.toMatchObject(opaque);
      // No alpha at all, an opaque entry of a palette, 16 bits a sample.
      await expect(build(pixelRow(2, [255, 255, 255]))).rejects.toMatchObject(opaque);
      await expect(build(pixelRow(3, [1], { trns: [0, 255] }))).rejects.toMatchObject(
        opaque,
      );
      await expect(
        build(pixelRow(6, [0, 0, 0, 0, 0, 0, 255, 255], { depth: 16 })),
      ).rejects.toMatchObject(opaque);
      await expect(build(VALID_PNG_BYTES)).rejects.toMatchObject({
        code: 'COMMAND_FAILED',
      });
      await build(DRAWN_PNG);
      await build(pixelRow(3, [0, 1], { trns: [0, 255], width: 2 }));
      await build(pixelRow(4, [255, 0, 0, 255], { width: 2 }));
      // Nothing drawn at all has transparent corners too.
      const blank = { code: 'BLANK_PICTURE' };
      await expect(build(BLANK_PNG)).rejects.toMatchObject(blank);
      await expect(build(BLANK_PNG, false)).rejects.toMatchObject(blank);
      await expect(build(pixelRow(4, [255, 0]))).rejects.toMatchObject(blank);
      // Without the frame the artwork owns its corners.
      await build(WHITE_PNG, false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('a blank picture is told from one faint pixel, however its rows are filtered', () => {
    const paeth = (a: number, b: number, c: number) => {
      const [pa, pb, pc] = [Math.abs(b - c), Math.abs(a - c), Math.abs(a + b - 2 * c)];
      return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
    };
    const predict = [
      () => 0,
      (a: number) => a,
      (_a: number, b: number) => b,
      (a: number, b: number) => (a + b) >> 1,
      paeth,
    ];
    const size = 5;
    const picture = (filter: number, visible?: [number, number]) => {
      const at = (x: number, y: number, channel: number) => {
        if (x < 0 || y < 0) return 0;
        if (channel < 3) return (x * 37 + y * 91 + channel * 50) % 256;
        return visible?.[0] === x && visible[1] === y ? 1 : 0;
      };
      const rows: number[] = [];
      for (let y = 0; y < size; y += 1) {
        rows.push(filter);
        for (let x = 0; x < size; x += 1)
          for (let c = 0; c < 4; c += 1) {
            const guess = predict[filter]?.(
              at(x - 1, y, c),
              at(x, y - 1, c),
              at(x - 1, y - 1, c),
            );
            rows.push((at(x, y, c) - (guess ?? 0)) & 255);
          }
      }
      return pngOf({ width: size, height: size, colour: 6, rows });
    };
    const opaque: [number, number][] = [
      [0, 0],
      [2, 3],
      [4, 4],
    ];
    for (let filter = 0; filter < predict.length; filter += 1) {
      expect(isBlankPicture(picture(filter))).toBe(true);
      for (const visible of opaque)
        expect(isBlankPicture(picture(filter, visible))).toBe(false);
    }
  });
});
