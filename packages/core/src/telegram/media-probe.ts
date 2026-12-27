/**
 * `ffprobe`-backed video and audio inspection for Telegram media delivery.
 *
 * Computes honest display dimensions accounting for `sample_aspect_ratio` and
 * right-angle container rotation from BOTH `side_data_list.rotation` and `tags.rotate`,
 * restricting `ffprobe` to `-protocol_whitelist file,pipe`.
 */

import { z } from 'zod';
import { runTelegramMediaCommand, TelegramMediaError } from './media-command';

/** Options for {@link probeTelegramVideo}. */
export interface ProbeTelegramVideoOptions {
  /** Custom `ffprobe` executable path. Default `'ffprobe'`. */
  readonly ffprobePath?: string;
  /** Command timeout in milliseconds. Default `20000`. */
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

/** Display-oriented video metadata returned by {@link probeTelegramVideo}. */
export interface TelegramVideoProbe {
  /** Display width in pixels (incorporating SAR and right-angle rotation). */
  readonly width: number;
  /** Display height in pixels (incorporating SAR and right-angle rotation). */
  readonly height: number;
  /** Duration in seconds (positive finite number). */
  readonly duration: number;
  /** Normalized right-angle rotation in degrees (`0`, `90`, `180`, or `270`). */
  readonly rotation: 0 | 90 | 180 | 270;
  /** Whether the container also contains at least one audio stream. */
  readonly hasAudio: boolean;
}

const ProbeStreamSchema = z
  .object({
    codec_type: z.string(),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
    duration: z.coerce.number().positive().optional(),
    sample_aspect_ratio: z.string().optional(),
    tags: z.object({ rotate: z.coerce.number().optional() }).loose().optional(),
    side_data_list: z
      .array(z.object({ rotation: z.coerce.number().optional() }).loose())
      .optional(),
  })
  .loose();

const ProbeOutputSchema = z
  .object({
    format: z
      .object({
        duration: z.coerce.number().positive().optional(),
      })
      .loose()
      .optional(),
    streams: z.array(ProbeStreamSchema).max(64),
  })
  .loose();

const DEFAULT_PROBE_TIMEOUT_MS = 20_000;

const VIDEO_PROBE_ARGS = [
  '-v',
  'error',
  '-protocol_whitelist',
  'file,pipe',
  '-show_entries',
  'format=duration:stream=codec_type,width,height,duration,sample_aspect_ratio:stream_tags=rotate:stream_side_data=rotation',
  '-of',
  'json',
] as const;

export async function runFfprobeJson(
  filePath: string,
  options: ProbeTelegramVideoOptions = {},
): Promise<z.infer<typeof ProbeOutputSchema>> {
  const ffprobe = options.ffprobePath ?? 'ffprobe';
  const output = await runTelegramMediaCommand(
    ffprobe,
    [...VIDEO_PROBE_ARGS, '-i', filePath],
    {
      timeoutMs: options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS,
      ...(options.signal !== undefined && { signal: options.signal }),
    },
  );
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(output);
  } catch (cause) {
    throw new TelegramMediaError('command-failed', {
      tool: ffprobe,
      message: 'Telegram media ffprobe output was not valid JSON',
      cause,
    });
  }
  const result = ProbeOutputSchema.safeParse(parsedJson);
  if (!result.success) {
    throw new TelegramMediaError('command-failed', {
      tool: ffprobe,
      message: `Telegram media ffprobe output had an unexpected shape: ${result.error.message}`,
      cause: result.error,
    });
  }
  return result.data;
}

function normalizeRightAngle(raw: number): 0 | 90 | 180 | 270 {
  if (!Number.isFinite(raw) || raw % 90 !== 0) {
    throw new TelegramMediaError('invalid-rotation', {
      message: `Telegram video rotation must be a multiple of 90 degrees, received ${raw}`,
    });
  }
  const normalized = ((raw % 360) + 360) % 360;
  if (normalized === 0 || normalized === 90 || normalized === 180 || normalized === 270) {
    return normalized;
  }
  throw new TelegramMediaError('invalid-rotation', {
    message: `Telegram video rotation must normalize to 0/90/180/270, received ${raw}`,
  });
}

function parseSampleAspectRatio(sar: string | undefined): readonly [number, number] {
  if (sar === undefined || sar === '' || sar === 'N/A' || sar === '0:1') {
    return [1, 1];
  }
  const parts = sar.split(':');
  if (parts.length !== 2) {
    throw new TelegramMediaError('invalid-aspect-ratio', {
      message: `Telegram video has an invalid sample_aspect_ratio: "${sar}"`,
    });
  }
  const numerator = Number(parts[0]);
  const denominator = Number(parts[1]);
  if (
    !Number.isFinite(numerator) ||
    !Number.isFinite(denominator) ||
    numerator <= 0 ||
    denominator <= 0
  ) {
    throw new TelegramMediaError('invalid-aspect-ratio', {
      message: `Telegram video has an invalid sample_aspect_ratio: "${sar}"`,
    });
  }
  return [numerator, denominator];
}

/**
 * Inspect a local video file with `ffprobe` (`-protocol_whitelist file,pipe`), returning
 * display dimensions adjusted for both `sample_aspect_ratio` and right-angle rotation
 * (`side_data_list.rotation` and `tags.rotate`), duration, and audio presence.
 */
export async function probeTelegramVideo(
  filePath: string,
  options: ProbeTelegramVideoOptions = {},
): Promise<TelegramVideoProbe> {
  const probe = await runFfprobeJson(filePath, options);
  const video = probe.streams.find((stream) => stream.codec_type === 'video');
  if (video === undefined || video.width === undefined || video.height === undefined) {
    throw new TelegramMediaError('missing-video-stream', {
      message: 'Telegram media file has no readable video stream',
    });
  }
  const duration = video.duration ?? probe.format?.duration;
  if (duration === undefined || !Number.isFinite(duration) || duration <= 0) {
    throw new TelegramMediaError('missing-video-stream', {
      message: 'Telegram video has no positive duration',
    });
  }

  const [numerator, denominator] = parseSampleAspectRatio(video.sample_aspect_ratio);
  const displayWidth = Math.max(1, Math.round((video.width * numerator) / denominator));
  const rawRotation =
    video.side_data_list?.find((side) => side.rotation !== undefined)?.rotation ??
    video.tags?.rotate ??
    0;
  const rotation = normalizeRightAngle(rawRotation);
  const turned = rotation === 90 || rotation === 270;

  return {
    width: turned ? video.height : displayWidth,
    height: turned ? displayWidth : video.height,
    duration,
    rotation,
    hasAudio: probe.streams.some((stream) => stream.codec_type === 'audio'),
  };
}

/** Internal helper reading audio stream presence and duration for `prepareTelegramVoice`. */
export async function probeTelegramAudioDuration(
  filePath: string,
  options: ProbeTelegramVideoOptions = {},
): Promise<number> {
  const probe = await runFfprobeJson(filePath, options);
  const audio = probe.streams.find((stream) => stream.codec_type === 'audio');
  if (audio === undefined) {
    throw new TelegramMediaError('missing-audio-stream', {
      message: 'Telegram voice file has no readable audio stream',
    });
  }
  const duration = audio.duration ?? probe.format?.duration;
  if (duration === undefined || !Number.isFinite(duration) || duration <= 0) {
    throw new TelegramMediaError('missing-audio-stream', {
      message: 'Telegram voice file has no positive duration',
    });
  }
  return duration;
}
