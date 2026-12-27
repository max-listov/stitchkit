import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  hasMp4Faststart,
  prepareTelegramVideo,
  prepareTelegramVoice,
  probeTelegramVideo,
  TelegramMediaError,
} from '../src/entrypoints/telegram';
import { unpackTelegramVoiceWaveform } from '../src/entrypoints/telegram/voice';
import { instanceOf } from './support/narrow';

const HAS_FFMPEG =
  spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0 &&
  spawnSync('ffprobe', ['-version'], { stdio: 'ignore' }).status === 0;

function makeBox(type: string, payloadBytes: number, extended = false): Buffer {
  if (extended) {
    const total = 16 + payloadBytes;
    const buf = Buffer.alloc(total);
    buf.writeUInt32BE(1, 0);
    buf.write(type, 4, 4, 'ascii');
    buf.writeBigUInt64BE(BigInt(total), 8);
    return buf;
  }
  const total = 8 + payloadBytes;
  const buf = Buffer.alloc(total);
  buf.writeUInt32BE(total, 0);
  buf.write(type, 4, 4, 'ascii');
  return buf;
}

function makeEofBox(type: string, payloadBytes: number): Buffer {
  const buf = Buffer.alloc(8 + payloadBytes);
  buf.writeUInt32BE(0, 0);
  buf.write(type, 4, 4, 'ascii');
  return buf;
}

function runFfmpegFixture(args: readonly string[]): void {
  const res = spawnSync(
    'ffmpeg',
    ['-nostdin', '-hide_banner', '-loglevel', 'error', ...args],
    {
      encoding: 'utf8',
    },
  );
  if (res.status !== 0) {
    throw new Error(`ffmpeg fixture generation failed: ${res.stderr}`);
  }
}

async function sha256File(filePath: string): Promise<string> {
  return createHash('sha256')
    .update(await readFile(filePath))
    .digest('hex');
}

let fixtureDir = '';

beforeAll(async () => {
  fixtureDir = await mkdtemp(join(tmpdir(), 'stitchkit-tg-media-test-'));
});

afterAll(async () => {
  if (fixtureDir !== '') {
    await rm(fixtureDir, { recursive: true, force: true });
  }
});

describe('hasMp4Faststart (synthetic ISO BMFF boxes)', () => {
  test('detects moov before mdat, moov after mdat, 64-bit extended boxes, EOF boxes, and invalid files', async () => {
    const fastPath = join(fixtureDir, 'fast.mp4');
    await writeFile(
      fastPath,
      Buffer.concat([makeBox('ftyp', 12), makeBox('moov', 24), makeBox('mdat', 64)]),
    );
    expect(await hasMp4Faststart(fastPath)).toBe(true);

    const slowPath = join(fixtureDir, 'slow.mp4');
    await writeFile(
      slowPath,
      Buffer.concat([makeBox('ftyp', 12), makeBox('mdat', 64), makeBox('moov', 24)]),
    );
    expect(await hasMp4Faststart(slowPath)).toBe(false);

    const extendedFastPath = join(fixtureDir, 'ext-fast.mp4');
    await writeFile(
      extendedFastPath,
      Buffer.concat([
        makeBox('ftyp', 8, true),
        makeBox('free', 10, true),
        makeBox('moov', 12, true),
        makeBox('mdat', 16, true),
      ]),
    );
    expect(await hasMp4Faststart(extendedFastPath)).toBe(true);

    const extendedSlowPath = join(fixtureDir, 'ext-slow.mp4');
    await writeFile(
      extendedSlowPath,
      Buffer.concat([
        makeBox('ftyp', 8),
        makeBox('mdat', 32, true),
        makeBox('moov', 12, true),
      ]),
    );
    expect(await hasMp4Faststart(extendedSlowPath)).toBe(false);

    const eofMoovPath = join(fixtureDir, 'eof-moov.mp4');
    await writeFile(
      eofMoovPath,
      Buffer.concat([makeBox('ftyp', 8), makeEofBox('moov', 20)]),
    );
    expect(await hasMp4Faststart(eofMoovPath)).toBe(true);

    const noMoovPath = join(fixtureDir, 'no-moov.mp4');
    await writeFile(
      noMoovPath,
      Buffer.concat([makeBox('ftyp', 8), makeEofBox('mdat', 20)]),
    );
    let caughtNoMoov: unknown;
    try {
      await hasMp4Faststart(noMoovPath);
    } catch (error) {
      caughtNoMoov = error;
    }
    expect(instanceOf(caughtNoMoov, TelegramMediaError).reason).toBe('invalid-mp4');

    const junkPath = join(fixtureDir, 'junk.txt');
    await writeFile(junkPath, 'not an mp4 file at all');
    let caughtJunk: unknown;
    try {
      await hasMp4Faststart(junkPath);
    } catch (error) {
      caughtJunk = error;
    }
    expect(instanceOf(caughtJunk, TelegramMediaError).reason).toBe('invalid-mp4');
  });
});

describe('probeTelegramVideo (stub ffprobe edge cases and errors)', () => {
  test('honors both side_data_list.rotation and tags.rotate, non-square SAR, timeouts, and structured errors', async () => {
    const makeStub = async (name: string, scriptBody: string): Promise<string> => {
      const p = join(fixtureDir, name);
      await writeFile(p, `#!/bin/sh\n${scriptBody}\n`);
      await chmod(p, 0o755);
      return p;
    };

    const dummyFile = join(fixtureDir, 'dummy.mp4');
    await writeFile(dummyFile, 'dummy');

    // tags.rotate = 90 + SAR 2:1 on 320x240 -> display before rotate 640x240 -> after 90°: 240x640
    const tagsRotateStub = await makeStub(
      'ffprobe-tags-rotate.sh',
      `cat <<'EOF'
{"format":{"duration":"4.5"},"streams":[{"codec_type":"video","width":320,"height":240,"duration":"4.5","sample_aspect_ratio":"2:1","tags":{"rotate":"90"}}]}
EOF`,
    );
    const tagged = await probeTelegramVideo(dummyFile, {
      ffprobePath: tagsRotateStub,
      timeoutMs: 5_000,
      signal: new AbortController().signal,
    });
    expect(tagged).toEqual({
      width: 240,
      height: 640,
      duration: 4.5,
      rotation: 90,
      hasAudio: false,
    });

    // side_data_list.rotation = -90 overrides tags.rotate
    const sideDataStub = await makeStub(
      'ffprobe-side-data.sh',
      `cat <<'EOF'
{"format":{"duration":"2.0"},"streams":[{"codec_type":"video","width":640,"height":360,"sample_aspect_ratio":"1:1","side_data_list":[{"rotation":-90}],"tags":{"rotate":"0"}},{"codec_type":"audio"}]}
EOF`,
    );
    const sideRotated = await probeTelegramVideo(dummyFile, {
      ffprobePath: sideDataStub,
    });
    expect(sideRotated).toEqual({
      width: 360,
      height: 640,
      duration: 2,
      rotation: 270,
      hasAudio: true,
    });

    // Invalid non-right-angle rotation
    const badRotateStub = await makeStub(
      'ffprobe-bad-rot.sh',
      `cat <<'EOF'
{"format":{"duration":"1.0"},"streams":[{"codec_type":"video","width":100,"height":100,"side_data_list":[{"rotation":45}]}]}
EOF`,
    );
    let caughtRot: unknown;
    try {
      await probeTelegramVideo(dummyFile, { ffprobePath: badRotateStub });
    } catch (error) {
      caughtRot = error;
    }
    expect(instanceOf(caughtRot, TelegramMediaError).reason).toBe('invalid-rotation');

    // Missing binary -> tool-unavailable
    let caughtMissing: unknown;
    try {
      await probeTelegramVideo(dummyFile, {
        ffprobePath: join(fixtureDir, 'definitely-missing-ffprobe'),
      });
    } catch (error) {
      caughtMissing = error;
    }
    expect(instanceOf(caughtMissing, TelegramMediaError).reason).toBe('tool-unavailable');

    // Timeout -> timeout
    const slowStub = await makeStub('ffprobe-slow.sh', 'sleep 5');
    let caughtTimeout: unknown;
    try {
      await probeTelegramVideo(dummyFile, { ffprobePath: slowStub, timeoutMs: 80 });
    } catch (error) {
      caughtTimeout = error;
    }
    expect(instanceOf(caughtTimeout, TelegramMediaError).reason).toBe('timeout');
  });
});

describe('live ffmpeg/ffprobe video and voice preparation', () => {
  test.skipIf(!HAS_FFMPEG)(
    'probes real rotated and non-square SAR MP4 files accurately',
    async () => {
      const rawMp4 = join(fixtureDir, 'raw-for-rotation.mp4');
      const rotatedMp4 = join(fixtureDir, 'rotated-90.mp4');
      runFfmpegFixture([
        '-f',
        'lavfi',
        '-i',
        'testsrc=duration=2:size=320x180:rate=15',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:duration=2',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-y',
        rawMp4,
      ]);
      runFfmpegFixture([
        '-display_rotation',
        '90',
        '-i',
        rawMp4,
        '-c',
        'copy',
        '-y',
        rotatedMp4,
      ]);

      const probedRot = await probeTelegramVideo(rotatedMp4);
      expect(probedRot.width).toBe(180);
      expect(probedRot.height).toBe(320);
      expect(probedRot.duration).toBeGreaterThan(1.5);
      expect(probedRot.hasAudio).toBe(true);
      expect(probedRot.rotation).toBe(90);

      // Verify prepared cover respects upright rotated display orientation.
      const preparedRot = await prepareTelegramVideo(rotatedMp4, { tempDir: fixtureDir });
      try {
        expect(preparedRot.width).toBe(180);
        expect(preparedRot.height).toBe(320);
        const rotCoverProbe = await probeTelegramVideo(preparedRot.cover);
        expect(rotCoverProbe.width).toBe(180);
        expect(rotCoverProbe.height).toBe(320);
      } finally {
        await preparedRot.dispose();
      }

      const sarMp4 = join(fixtureDir, 'nonsquare-sar.mp4');
      runFfmpegFixture([
        '-f',
        'lavfi',
        '-i',
        'testsrc=duration=1.5:size=160x180:rate=15',
        '-vf',
        'setsar=2/1',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-y',
        sarMp4,
      ]);

      const probedSar = await probeTelegramVideo(sarMp4);
      expect(probedSar.width).toBe(320);
      expect(probedSar.height).toBe(180);
      expect(probedSar.hasAudio).toBe(false);
    },
  );

  test.skipIf(!HAS_FFMPEG)(
    'prepareTelegramVideo remuxes non-faststart MP4, skips remux when already faststart, builds cover/thumbnail, validates offsets, and cleans up on dispose',
    async () => {
      const slowMp4 = join(fixtureDir, 'needs-faststart.mp4');
      runFfmpegFixture([
        '-f',
        'lavfi',
        '-i',
        'testsrc=duration=2:size=640x360:rate=15',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=520:duration=2',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-y',
        slowMp4,
      ]);
      expect(await hasMp4Faststart(slowMp4)).toBe(false);

      // Out-of-range coverAt and startTimestamp refuse cleanly before doing work.
      let caughtCoverAt: unknown;
      try {
        await prepareTelegramVideo(slowMp4, { coverAt: 999 });
      } catch (error) {
        caughtCoverAt = error;
      }
      expect(instanceOf(caughtCoverAt, TelegramMediaError).reason).toBe('invalid-offset');

      let caughtStart: unknown;
      try {
        await prepareTelegramVideo(slowMp4, { startTimestamp: -1 });
      } catch (error) {
        caughtStart = error;
      }
      expect(instanceOf(caughtStart, TelegramMediaError).reason).toBe('invalid-offset');

      // Full preparation of non-faststart video.
      const prepared = await prepareTelegramVideo(slowMp4, {
        ffmpegPath: 'ffmpeg',
        ffprobePath: 'ffprobe',
        coverAt: 1,
        startTimestamp: 1,
        tempDir: fixtureDir,
        timeoutMs: 30_000,
        signal: new AbortController().signal,
      });
      const scratchDir = dirname(prepared.cover);
      try {
        expect(prepared.remuxed).toBe(true);
        expect(prepared.path).not.toBe(slowMp4);
        expect(await hasMp4Faststart(prepared.path)).toBe(true);
        expect(prepared.width).toBe(640);
        expect(prepared.height).toBe(360);
        expect(prepared.duration).toBeGreaterThanOrEqual(2);
        expect(prepared.supports_streaming).toBe(true);
        expect(prepared.startTimestamp).toBe(1);

        const coverStat = await stat(prepared.cover);
        const thumbStat = await stat(prepared.thumbnail);
        expect(coverStat.size).toBeGreaterThan(0);
        expect(coverStat.size).toBeLessThan(5 * 1024 * 1024);
        expect(thumbStat.size).toBeGreaterThan(0);
        expect(thumbStat.size).toBeLessThan(200_000);

        const thumbProbe = await probeTelegramVideo(prepared.thumbnail);
        expect(thumbProbe.width).toBeLessThanOrEqual(320);
        expect(thumbProbe.height).toBeLessThanOrEqual(320);
      } finally {
        await prepared.dispose();
      }
      await expect(stat(scratchDir)).rejects.toThrow();

      // Already-faststart video skips remux and supports custom coverImage.
      const fastMp4 = join(fixtureDir, 'already-faststart.mp4');
      runFfmpegFixture([
        '-f',
        'lavfi',
        '-i',
        'testsrc=duration=2:size=480x270:rate=15',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-movflags',
        '+faststart',
        '-y',
        fastMp4,
      ]);
      expect(await hasMp4Faststart(fastMp4)).toBe(true);

      const customCover = join(fixtureDir, 'custom-cover.png');
      runFfmpegFixture([
        '-f',
        'lavfi',
        '-i',
        'color=c=blue:size=800x600:d=1',
        '-frames:v',
        '1',
        '-y',
        customCover,
      ]);

      const preparedFast = await prepareTelegramVideo(fastMp4, {
        coverImage: customCover,
        tempDir: fixtureDir,
      });
      try {
        expect(preparedFast.remuxed).toBe(false);
        expect(preparedFast.path).toBe(fastMp4);
        const coverProbe = await probeTelegramVideo(preparedFast.cover);
        expect(coverProbe.width).toBe(800);
        expect(coverProbe.height).toBe(600);
      } finally {
        await preparedFast.dispose();
      }
      // Source video stays untouched after dispose().
      expect((await stat(fastMp4)).size).toBeGreaterThan(0);
    },
  );

  test.skipIf(!HAS_FFMPEG)(
    'prepareTelegramVoice computes duration and 63-byte packed waveform without touching source bytes',
    async () => {
      const voiceOgg = join(fixtureDir, 'voice.ogg');
      runFfmpegFixture([
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:duration=2',
        '-c:a',
        'libopus',
        '-b:a',
        '32k',
        '-y',
        voiceOgg,
      ]);
      const hashBefore = await sha256File(voiceOgg);

      const voice = await prepareTelegramVoice(voiceOgg, {
        ffmpegPath: 'ffmpeg',
        ffprobePath: 'ffprobe',
        tempDir: fixtureDir,
        timeoutMs: 30_000,
        signal: new AbortController().signal,
      });

      expect(voice.path).toBe(voiceOgg);
      expect(voice.duration).toBeGreaterThanOrEqual(2);
      expect(voice.durationSeconds).toBeGreaterThan(1.8);
      expect(Buffer.from(voice.waveform, 'base64').byteLength).toBe(63);
      const bars = unpackTelegramVoiceWaveform(voice.waveform);
      expect(bars).toHaveLength(100);
      expect(bars.some((bar) => bar > 0)).toBe(true);
      expect(await sha256File(voiceOgg)).toBe(hashBefore);

      // Video-only file without audio stream refuses with missing-audio-stream.
      const silentMp4 = join(fixtureDir, 'silent-video.mp4');
      runFfmpegFixture([
        '-f',
        'lavfi',
        '-i',
        'testsrc=duration=1:size=160x120:rate=10',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-y',
        silentMp4,
      ]);
      let caughtNoAudio: unknown;
      try {
        await prepareTelegramVoice(silentMp4);
      } catch (error) {
        caughtNoAudio = error;
      }
      expect(instanceOf(caughtNoAudio, TelegramMediaError).reason).toBe(
        'missing-audio-stream',
      );
    },
  );
});
