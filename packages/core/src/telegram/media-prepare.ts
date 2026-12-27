/**
 * Peer-free video and voice preparation for Telegram Bot API (`sendVideo` / `sendVoice`).
 *
 * Uses optional `ffmpeg` / `ffprobe` binaries directly (no `grammy`, no `sharp`):
 * - `prepareTelegramVideo`: probes honest display dimensions, remuxes `-c copy -movflags +faststart`
 *   only when `moov` is not first, generates `cover` (`<= 2560px`, `< 5 MiB`) and `thumbnail`
 *   (`<= 320px`, `< 200 KB`) from one source, and cleans up its private temp directory on `dispose()`.
 * - `prepareTelegramVoice`: probes audio duration and decodes a temporary PCM side copy into
 *   `readTelegramVoiceWaveform`, leaving the source voice file byte-for-byte untouched.
 */

import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { abortReason } from '../internal/abort-race';
import { assertTimerMs } from '../internal/deadline';
import { runTelegramMediaCommand, TelegramMediaError } from './media-command';
import { probeTelegramAudioDuration, probeTelegramVideo } from './media-probe';
import { hasMp4Faststart } from './mp4-faststart';
import { readTelegramVoiceWaveform } from './voice-waveform-pcm';

const DEFAULT_PREPARE_TIMEOUT_MS = 60_000;
const COVER_MAX_SIDE = 2560;
const COVER_MAX_BYTES = 5 * 1024 * 1024;
const THUMBNAIL_MAX_SIDE = 320;
const THUMBNAIL_MAX_BYTES = 200_000;
const JPEG_QUALITIES = [4, 8, 16, 24, 31] as const;

const FFMPEG_BASE_ARGS = [
  '-nostdin',
  '-hide_banner',
  '-loglevel',
  'error',
  '-threads',
  '2',
  '-filter_threads',
  '1',
] as const;

/** Options for {@link prepareTelegramVideo}. */
export interface PrepareTelegramVideoOptions {
  /** Custom `ffmpeg` executable path. Default `'ffmpeg'`. */
  readonly ffmpegPath?: string;
  /** Custom `ffprobe` executable path. Default `'ffprobe'`. */
  readonly ffprobePath?: string;
  /** Frame timestamp in seconds for the generated cover/thumbnail (`0..duration`). Default: midpoint. */
  readonly coverAt?: number;
  /** Optional custom image path to resize into `cover` and `thumbnail` instead of extracting a video frame. */
  readonly coverImage?: string;
  /** Optional playback start timestamp in seconds (`0..duration`), returned as integer `startTimestamp`. */
  readonly startTimestamp?: number;
  /** Parent directory for the private temporary scratch directory. Default `os.tmpdir()`. */
  readonly tempDir?: string;
  /** Per-command timeout in milliseconds. Default `60000`. */
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

/** Prepared video assets and Bot API metadata returned by {@link prepareTelegramVideo}. */
export interface PreparedTelegramVideo {
  /** Path to the faststart-ready MP4 (either the original `source` or a remuxed temp copy). */
  readonly path: string;
  /** `true` when lossless `-movflags +faststart` remuxing was performed; `false` when already faststart. */
  readonly remuxed: boolean;
  readonly width: number;
  readonly height: number;
  readonly duration: number;
  readonly supports_streaming: true;
  /** Path to generated JPEG cover (`<= 2560px`, `< 5 MiB`). */
  readonly cover: string;
  /** Path to generated JPEG thumbnail (`<= 320px`, `< 200 KB`), derived from `cover`. */
  readonly thumbnail: string;
  readonly startTimestamp?: number;
  /** Remove the private temporary directory (never deletes the original `source` file). */
  dispose(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}

/** Options for {@link prepareTelegramVoice}. */
export interface PrepareTelegramVoiceOptions {
  /** Custom `ffmpeg` executable path. Default `'ffmpeg'`. */
  readonly ffmpegPath?: string;
  /** Custom `ffprobe` executable path. Default `'ffprobe'`. */
  readonly ffprobePath?: string;
  /** Parent directory for temporary PCM side copy. Default `os.tmpdir()`. */
  readonly tempDir?: string;
  /** Per-command timeout in milliseconds. Default `60000`. */
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

/** Prepared voice metadata and packed waveform returned by {@link prepareTelegramVoice}. */
export interface PreparedTelegramVoice {
  /** The untouched original source file path. */
  readonly path: string;
  /** Positive integer duration in seconds for `sendVoice.duration`. */
  readonly duration: number;
  /** Exact probed duration in seconds. */
  readonly durationSeconds: number;
  /** Base64-encoded 63-byte Telegram waveform for `sendVoice.waveform`. */
  readonly waveform: string;
}

function assertOffsetWithinDuration(
  name: string,
  value: number | undefined,
  duration: number,
): void {
  if (value === undefined) return;
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > duration
  ) {
    throw new TelegramMediaError('invalid-offset', {
      message: `Telegram video ${name} must be between 0 and duration (${duration}s), received ${String(value)}`,
    });
  }
}

async function renderBoundedJpeg(
  ffmpegPath: string,
  buildArgs: (quality: number) => readonly string[],
  destination: string,
  maxBytes: number,
  tooLargeReason: 'cover-too-large' | 'thumbnail-too-large',
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  for (const quality of JPEG_QUALITIES) {
    await runTelegramMediaCommand(
      ffmpegPath,
      [...FFMPEG_BASE_ARGS, ...buildArgs(quality), '-y', destination],
      { timeoutMs, ...(signal !== undefined && { signal }) },
    );
    const info = await stat(destination);
    if (info.size > 0 && info.size < maxBytes) return;
  }
  throw new TelegramMediaError(tooLargeReason, {
    message: `Telegram video ${tooLargeReason === 'cover-too-large' ? 'cover' : 'thumbnail'} exceeded ${maxBytes} bytes`,
  });
}

/**
 * Prepare a local MP4 video for Telegram `sendVideo`:
 * validates `coverAt`/`startTimestamp`, ensures `moov` precedes `mdat` via lossless
 * `-c copy -movflags +faststart` only when needed, renders `cover` (`<= 2560px`, `< 5 MiB`)
 * and `thumbnail` (`<= 320px`, `< 200 KB`), and returns a disposable handle cleaning up temp files.
 */
export async function prepareTelegramVideo(
  source: string,
  options: PrepareTelegramVideoOptions = {},
): Promise<PreparedTelegramVideo> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_PREPARE_TIMEOUT_MS;
  assertTimerMs('timeoutMs', timeoutMs);
  if (options.signal?.aborted) throw abortReason(options.signal);

  const ffmpegPath = options.ffmpegPath ?? 'ffmpeg';
  const ffprobePath = options.ffprobePath ?? 'ffprobe';

  const initialProbe = await probeTelegramVideo(source, {
    ffprobePath,
    timeoutMs,
    ...(options.signal !== undefined && { signal: options.signal }),
  });
  assertOffsetWithinDuration('coverAt', options.coverAt, initialProbe.duration);
  assertOffsetWithinDuration(
    'startTimestamp',
    options.startTimestamp,
    initialProbe.duration,
  );

  const scratchDir = await mkdtemp(
    join(options.tempDir ?? tmpdir(), 'stitchkit-tg-video-'),
  );
  let disposed = false;
  const dispose = async (): Promise<void> => {
    if (disposed) return;
    disposed = true;
    await rm(scratchDir, { recursive: true, force: true });
  };

  try {
    let videoPath = source;
    let remuxed = false;
    const faststart = await hasMp4Faststart(source);
    if (!faststart) {
      videoPath = join(scratchDir, 'stream.mp4');
      await runTelegramMediaCommand(
        ffmpegPath,
        [
          ...FFMPEG_BASE_ARGS,
          '-protocol_whitelist',
          'file,pipe',
          '-i',
          source,
          '-map',
          '0:v:0',
          '-map',
          '0:a?',
          '-c',
          'copy',
          '-map_metadata',
          '0',
          '-movflags',
          '+faststart',
          '-y',
          videoPath,
        ],
        { timeoutMs, ...(options.signal !== undefined && { signal: options.signal }) },
      );
      if (!(await hasMp4Faststart(videoPath))) {
        throw new TelegramMediaError('invalid-mp4', {
          message: 'Remuxed Telegram video still does not have moov before mdat',
        });
      }
      remuxed = true;
    }

    const facts = remuxed
      ? await probeTelegramVideo(videoPath, {
          ffprobePath,
          timeoutMs,
          ...(options.signal !== undefined && { signal: options.signal }),
        })
      : initialProbe;

    const cover = join(scratchDir, 'cover.jpg');
    const thumbnail = join(scratchDir, 'thumbnail.jpg');

    if (options.coverImage !== undefined) {
      await renderBoundedJpeg(
        ffmpegPath,
        (quality) => [
          '-protocol_whitelist',
          'file,pipe',
          '-i',
          options.coverImage ?? '',
          '-frames:v',
          '1',
          '-vf',
          `scale='min(${COVER_MAX_SIDE},iw)':'min(${COVER_MAX_SIDE},ih)':force_original_aspect_ratio=decrease`,
          '-q:v',
          String(quality),
        ],
        cover,
        COVER_MAX_BYTES,
        'cover-too-large',
        timeoutMs,
        options.signal,
      );
    } else {
      const factor = Math.min(
        1,
        COVER_MAX_SIDE / facts.width,
        COVER_MAX_SIDE / facts.height,
      );
      const coverW = Math.max(1, Math.round(facts.width * factor));
      const coverH = Math.max(1, Math.round(facts.height * factor));
      const seekAt =
        options.coverAt !== undefined
          ? Math.min(options.coverAt, Math.max(0, facts.duration - 0.05))
          : facts.duration / 2;
      await renderBoundedJpeg(
        ffmpegPath,
        (quality) => [
          '-ss',
          String(seekAt),
          '-protocol_whitelist',
          'file,pipe',
          '-i',
          videoPath,
          '-frames:v',
          '1',
          '-vf',
          `scale=${coverW}:${coverH},setsar=1`,
          '-q:v',
          String(quality),
        ],
        cover,
        COVER_MAX_BYTES,
        'cover-too-large',
        timeoutMs,
        options.signal,
      );
    }

    await renderBoundedJpeg(
      ffmpegPath,
      (quality) => [
        '-protocol_whitelist',
        'file,pipe',
        '-i',
        cover,
        '-frames:v',
        '1',
        '-vf',
        `scale='min(${THUMBNAIL_MAX_SIDE},iw)':'min(${THUMBNAIL_MAX_SIDE},ih)':force_original_aspect_ratio=decrease`,
        '-q:v',
        String(quality),
      ],
      thumbnail,
      THUMBNAIL_MAX_BYTES,
      'thumbnail-too-large',
      timeoutMs,
      options.signal,
    );

    if (options.signal?.aborted) throw abortReason(options.signal);

    return {
      path: videoPath,
      remuxed,
      width: facts.width,
      height: facts.height,
      duration: Math.max(1, Math.ceil(facts.duration)),
      supports_streaming: true,
      cover,
      thumbnail,
      ...(options.startTimestamp !== undefined && {
        startTimestamp: Math.floor(options.startTimestamp),
      }),
      dispose,
      [Symbol.asyncDispose]: dispose,
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}

/**
 * Prepare a local voice recording for Telegram `sendVoice`:
 * probes audio duration with `ffprobe` and decodes a temporary mono 8 kHz `s16le` PCM copy
 * into `readTelegramVoiceWaveform`, leaving the source recording byte-for-byte untouched.
 */
export async function prepareTelegramVoice(
  source: string,
  options: PrepareTelegramVoiceOptions = {},
): Promise<PreparedTelegramVoice> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_PREPARE_TIMEOUT_MS;
  assertTimerMs('timeoutMs', timeoutMs);
  if (options.signal?.aborted) throw abortReason(options.signal);

  const ffmpegPath = options.ffmpegPath ?? 'ffmpeg';
  const ffprobePath = options.ffprobePath ?? 'ffprobe';

  const durationSeconds = await probeTelegramAudioDuration(source, {
    ffprobePath,
    timeoutMs,
    ...(options.signal !== undefined && { signal: options.signal }),
  });

  const scratchDir = await mkdtemp(
    join(options.tempDir ?? tmpdir(), 'stitchkit-tg-voice-'),
  );
  try {
    const pcmPath = join(scratchDir, 'waveform.pcm');
    await runTelegramMediaCommand(
      ffmpegPath,
      [
        ...FFMPEG_BASE_ARGS,
        '-protocol_whitelist',
        'file,pipe',
        '-i',
        source,
        '-map',
        '0:a:0',
        '-ac',
        '1',
        '-ar',
        '8000',
        '-f',
        's16le',
        '-y',
        pcmPath,
      ],
      { timeoutMs, ...(options.signal !== undefined && { signal: options.signal }) },
    );
    const waveform = await readTelegramVoiceWaveform(pcmPath, {
      ...(options.signal !== undefined && { signal: options.signal }),
    });
    return {
      path: source,
      duration: Math.max(1, Math.ceil(durationSeconds)),
      durationSeconds,
      waveform,
    };
  } finally {
    await rm(scratchDir, { recursive: true, force: true });
  }
}
