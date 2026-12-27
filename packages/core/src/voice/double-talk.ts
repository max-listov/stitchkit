import { levelAt, pcm16Samples, rmsOf } from './voice-level';

/**
 * Acoustic double-talk detector: separates far-end speech over the agent's voice from the
 * agent's own returning echo by learning the line's echo delay and gain per 20 ms block.
 */

/** Block duration in milliseconds used by the envelope echo estimator. */
export const DOUBLE_TALK_BLOCK_MS = 20;

const LEARN_MIN_BLOCKS = 50;
const LEARN_MIN_CORRELATION = 0.5;
const MIN_CHANGE_CORRELATION = 0.15;
const RELEARN_MIN_CORRELATION = 0.7;
const NO_ECHO_SILENT_SHARE = 0.9;
const RECENT_LEVELS = 10;
const GAIN_SHARE = 0.9;
const GAIN_STEPS = 50;
const LEARN_DECAY = 0.995;
const LEVEL_LOG_FLOOR = 1e-4;
const CHECK_DECAY = 0.985;
const TAIL_DECAY = 0.7;
const TAIL_BLOCKS = 3;
const TAIL_RISE = 1.5;

/** Tuning thresholds for {@link createDoubleTalkDetector}. */
export interface DoubleTalkSettings {
  /** Longest echo delay searched for, in milliseconds. */
  readonly echoMaxDelayMs: number;
  /** Conservative echo gain assumed before the echo path is learned (default `0.5`, -6 dB). */
  readonly assumedEchoGain: number;
  /** Margin above predicted echo required to classify a far block as far-end speech. */
  readonly speechOverEcho: number;
  /** Far-end RMS floor below which a block is treated as silence. */
  readonly speechFloor: number;
  /** Speech blocks within the last `onsetBlocks + 1` blocks required to trigger double talk. */
  readonly onsetBlocks: number;
  /** Same threshold on lines with no returning echo, rejecting short echo-canceller bursts. */
  readonly noEchoOnsetBlocks: number;
  /** Quiet blocks required before a new double-talk onset can fire. */
  readonly rearmBlocks: number;
}

/** Default acoustic double-talk thresholds verified on live voice lines. */
export const DEFAULT_DOUBLE_TALK_SETTINGS: DoubleTalkSettings = {
  echoMaxDelayMs: 1_500,
  assumedEchoGain: 0.5,
  speechOverEcho: 1.5,
  speechFloor: 0.01,
  onsetBlocks: 3,
  noEchoOnsetBlocks: 5,
  rearmBlocks: 15,
};

/** One timestamped PCM16 audio frame fed into {@link DoubleTalkDetector}. */
export interface DoubleTalkFrame {
  /** Offset of the frame's first sample from the start of the conversation, in milliseconds. */
  readonly timestampMs: number;
  readonly sampleRate: number;
  readonly pcm16: Uint8Array;
}

/** Currently learned acoustic echo path. */
export type DoubleTalkPath =
  | { readonly kind: 'unknown' }
  | { readonly kind: 'none' }
  | { readonly kind: 'echo'; readonly delayMs: number; readonly gain: number };

/** Stateful acoustic double-talk detector distinguishing far-end speech from returning echo. */
export interface DoubleTalkDetector {
  /** Record outgoing agent audio as it starts playing on the line. */
  sent(frame: DoubleTalkFrame): void;
  /** Truncate outgoing audio sent after `atMs` when playout is paused or stopped early. */
  cut(atMs: number): void;
  /** Feed incoming far-end audio; returns the onset timestamp (ms) when double talk starts, else `null`. */
  heard(frame: DoubleTalkFrame): number | null;
  /** Whether the latest far-end block was classified as far-end speech. */
  speaking(): boolean;
  /** Whether far-end speech was heard at or after `atMs`; `null` while the echo path is unknown. */
  spokeSince(atMs: number): boolean | null;
  /** Current learned echo path. */
  path(): DoubleTalkPath;
  /** Last 10 far-end blocks (200 ms) with measured far level and predicted echo level. */
  recentLevels(): readonly { readonly far: number; readonly echo: number }[];
}

/** Options for {@link createDoubleTalkDetector}. */
export interface CreateDoubleTalkDetectorOptions {
  /** Sample rate at which the far end is heard (Hz), e.g. `16_000`. */
  readonly hearingRate: number;
  /** Partial or complete overrides for {@link DEFAULT_DOUBLE_TALK_SETTINGS}. */
  readonly settings?: Partial<DoubleTalkSettings>;
}

interface EnvelopeSums {
  add(lag: number, ours: number, far: number): void;
  correlation(lag: number): number | null;
  ratio(lag: number): number;
  copyFrom(other: EnvelopeSums): void;
  readonly arrays: readonly Float64Array[];
}

function createEnvelopeSums(lags: number, decay: number): EnvelopeSums {
  const sx = new Float64Array(lags);
  const sy = new Float64Array(lags);
  const sxx = new Float64Array(lags);
  const syy = new Float64Array(lags);
  const sxy = new Float64Array(lags);
  const n = new Float64Array(lags);
  const linearXx = new Float64Array(lags);
  const linearXy = new Float64Array(lags);
  const arrays = [sx, sy, sxx, syy, sxy, n, linearXx, linearXy];
  return {
    arrays,
    add(lag, x, y) {
      const lx = Math.log(x);
      const ly = Math.log(Math.max(y, LEVEL_LOG_FLOOR));
      sx[lag] = (sx[lag] ?? 0) * decay + lx;
      sy[lag] = (sy[lag] ?? 0) * decay + ly;
      sxx[lag] = (sxx[lag] ?? 0) * decay + lx * lx;
      syy[lag] = (syy[lag] ?? 0) * decay + ly * ly;
      sxy[lag] = (sxy[lag] ?? 0) * decay + lx * ly;
      n[lag] = (n[lag] ?? 0) * decay + 1;
      linearXx[lag] = (linearXx[lag] ?? 0) * decay + x * x;
      linearXy[lag] = (linearXy[lag] ?? 0) * decay + x * y;
    },
    correlation(lag) {
      const count = n[lag] ?? 0;
      if (count < LEARN_MIN_BLOCKS) return null;
      const mx = (sx[lag] ?? 0) / count;
      const my = (sy[lag] ?? 0) / count;
      const cov = (sxy[lag] ?? 0) / count - mx * my;
      const vx = (sxx[lag] ?? 0) / count - mx * mx;
      const vy = (syy[lag] ?? 0) / count - my * my;
      if (vx <= 0 || vy <= 0) return null;
      return cov / Math.sqrt(vx * vy);
    },
    ratio: (lag) => Math.min(1, Math.max(0, (linearXy[lag] ?? 0) / (linearXx[lag] || 1))),
    copyFrom(other) {
      for (const [index, array] of other.arrays.entries()) arrays[index]?.set(array);
    },
  };
}

function bestLag(sums: EnvelopeSums, maxLag: number): { lag: number; r: number } {
  let best = { lag: -1, r: -1 };
  for (let lag = 0; lag <= maxLag; lag += 1) {
    const r = sums.correlation(lag);
    if (r !== null && r > best.r) best = { lag, r };
  }
  return best;
}

function oursAroundBlock(
  ours: ReadonlyMap<number, number>,
  block: number,
  lag: number,
): number {
  let loudest = 0;
  for (let jitter = -1; jitter <= 1; jitter += 1) {
    loudest = Math.max(loudest, ours.get(block - lag + jitter) ?? 0);
  }
  return loudest;
}

function predictEchoAt(
  ours: ReadonlyMap<number, number>,
  learned: DoubleTalkPath,
  maxLag: number,
  assumedEchoGain: number,
  block: number,
  tail: boolean,
): number {
  if (learned.kind === 'none') return 0;
  if (learned.kind === 'echo') {
    const lag = Math.round(learned.delayMs / DOUBLE_TALK_BLOCK_MS);
    let held = oursAroundBlock(ours, block, lag);
    if (tail) {
      for (let late = 1; late <= TAIL_BLOCKS; late += 1) {
        held = Math.max(
          held,
          (ours.get(block - lag - 1 - late) ?? 0) * TAIL_DECAY ** late,
        );
      }
    }
    return learned.gain * held;
  }
  let loudest = 0;
  for (let lag = 0; lag <= maxLag; lag += 1) {
    loudest = Math.max(loudest, ours.get(block - lag) ?? 0);
  }
  return assumedEchoGain * loudest;
}

/** Create an acoustic double-talk detector for a live voice channel. */
export function createDoubleTalkDetector(
  options: CreateDoubleTalkDetectorOptions,
): DoubleTalkDetector {
  const settings: DoubleTalkSettings = {
    ...DEFAULT_DOUBLE_TALK_SETTINGS,
    ...options.settings,
  };
  const maxLag = Math.round(settings.echoMaxDelayMs / DOUBLE_TALK_BLOCK_MS);
  const ours = new Map<number, number>();
  const quiet = createEnvelopeSums(maxLag + 1, LEARN_DECAY);
  const every = createEnvelopeSums(maxLag + 1, CHECK_DECAY);
  const changes = createEnvelopeSums(maxLag + 1, LEARN_DECAY);
  let voicedBlocks = 0;
  let silentUnderVoice = 0;
  let learned: DoubleTalkPath = { kind: 'unknown' };
  const strengths = new Float64Array(GAIN_STEPS + 1);
  let strengthsLag = -1;
  const recent: boolean[] = [];
  const recentKept = Math.max(settings.onsetBlocks, settings.noEchoOnsetBlocks) + 1;
  const recentLevels: { far: number; echo: number }[] = [];
  let runStartMs: number | null = null;
  let quietBlocks = settings.rearmBlocks;
  let latestHeard = Number.NEGATIVE_INFINITY;
  let lastSpokeMs: number | null = null;
  let lastFar = 0;

  function strengthAt(block: number, far: number, lag: number): number {
    if (Math.abs(lag - strengthsLag) > 1) {
      strengths.fill(0);
      strengthsLag = lag;
    }
    const level = oursAroundBlock(ours, block, lag);
    if (level >= settings.speechFloor) {
      for (let step = 0; step <= GAIN_STEPS; step += 1) {
        strengths[step] = (strengths[step] ?? 0) * LEARN_DECAY;
      }
      const step = Math.min(GAIN_STEPS, Math.ceil((far / level) * GAIN_STEPS));
      strengths[step] = (strengths[step] ?? 0) + 1;
    }
    let total = 0;
    for (const count of strengths) total += count;
    if (total < LEARN_MIN_BLOCKS / 2) return 0;
    let under = 0;
    for (let step = 0; step <= GAIN_STEPS; step += 1) {
      under += strengths[step] ?? 0;
      if (under >= total * GAIN_SHARE) return step / GAIN_STEPS;
    }
    return 1;
  }

  function learn(block: number, far: number, speech: boolean): void {
    const change =
      Math.max(settings.speechFloor, far) / Math.max(settings.speechFloor, lastFar);
    let anyVoice = false;
    for (let lag = 0; lag <= maxLag; lag += 1) {
      const x = ours.get(block - lag) ?? 0;
      if (x < settings.speechFloor) continue;
      anyVoice = true;
      every.add(lag, x, far);
      const previous = ours.get(block - lag - 1) ?? 0;
      if (previous >= settings.speechFloor) changes.add(lag, x / previous, change);
      if (!speech) quiet.add(lag, x, far);
    }
    const wrong =
      learned.kind === 'echo' &&
      (() => {
        const truth = bestLag(every, maxLag);
        return (
          truth.r >= RELEARN_MIN_CORRELATION &&
          Math.abs(truth.lag - Math.round(learned.delayMs / DOUBLE_TALK_BLOCK_MS)) > 1
        );
      })();
    if (wrong) quiet.copyFrom(every);
    if (speech && !wrong) return;
    if (!speech && anyVoice) {
      voicedBlocks += 1;
      if (far < settings.speechFloor) silentUnderVoice += 1;
    }
    const best = bestLag(quiet, maxLag);
    const slope = changes.correlation(best.lag);
    if (
      best.r >= LEARN_MIN_CORRELATION &&
      (best.r >= RELEARN_MIN_CORRELATION ||
        (slope !== null && slope >= MIN_CHANGE_CORRELATION))
    ) {
      const gain = Math.max(quiet.ratio(best.lag), strengthAt(block, far, best.lag));
      learned = { kind: 'echo', delayMs: best.lag * DOUBLE_TALK_BLOCK_MS, gain };
    } else if (
      voicedBlocks >= LEARN_MIN_BLOCKS * 2 &&
      silentUnderVoice / voicedBlocks >= NO_ECHO_SILENT_SHARE
    ) {
      learned = { kind: 'none' };
    }
  }

  return {
    sent(frame) {
      const samples = pcm16Samples(frame.pcm16);
      const perBlock = Math.round((frame.sampleRate * DOUBLE_TALK_BLOCK_MS) / 1000);
      for (let at = 0; at + perBlock <= samples.length; at += perBlock) {
        const ms = frame.timestampMs + (at / frame.sampleRate) * 1000;
        const block = Math.round(ms / DOUBLE_TALK_BLOCK_MS);
        const level = levelAt(
          samples.subarray(at, at + perBlock),
          frame.sampleRate,
          options.hearingRate,
        );
        ours.set(block, Math.max(level, ours.get(block) ?? 0));
      }
    },
    cut(atMs) {
      const from = Math.round(atMs / DOUBLE_TALK_BLOCK_MS);
      for (const block of ours.keys()) if (block >= from) ours.delete(block);
    },
    heard(frame) {
      const samples = pcm16Samples(frame.pcm16);
      const perBlock = Math.round((frame.sampleRate * DOUBLE_TALK_BLOCK_MS) / 1000);
      let onset: number | null = null;
      for (let at = 0; at + perBlock <= samples.length; at += perBlock) {
        const ms = frame.timestampMs + (at / frame.sampleRate) * 1000;
        const block = Math.round(ms / DOUBLE_TALK_BLOCK_MS);
        if (block > latestHeard) {
          latestHeard = block;
          for (const old of ours.keys()) if (old < block - maxLag - 4) ours.delete(old);
        }
        const far = rmsOf(samples.subarray(at, at + perBlock));
        const echo = predictEchoAt(
          ours,
          learned,
          maxLag,
          settings.assumedEchoGain,
          block,
          far <= lastFar * TAIL_RISE,
        );
        const speech =
          far >= settings.speechFloor && far > echo * settings.speechOverEcho;
        learn(block, far, speech);
        lastFar = far;
        if (speech) lastSpokeMs = ms;
        recent.push(speech);
        recentLevels.push({ far, echo });
        if (recentLevels.length > RECENT_LEVELS) recentLevels.shift();
        if (recent.length > recentKept) recent.shift();
        const onsetBlocks =
          learned.kind === 'none' ? settings.noEchoOnsetBlocks : settings.onsetBlocks;
        const run = recent.slice(-(onsetBlocks + 1));
        if (speech) {
          if (runStartMs === null) runStartMs = ms;
        } else if (run.every((value) => !value)) {
          runStartMs = null;
        }
        const spoken = run.filter(Boolean).length;
        if (spoken >= onsetBlocks && quietBlocks >= settings.rearmBlocks) {
          onset = runStartMs ?? ms;
          quietBlocks = 0;
        } else if (speech) {
          if (quietBlocks < settings.rearmBlocks) quietBlocks = 0;
        } else {
          quietBlocks += 1;
        }
      }
      return onset;
    },
    speaking: () => recent.at(-1) === true,
    spokeSince(atMs) {
      if (learned.kind === 'unknown') return null;
      if (learned.kind === 'none') return true;
      return lastSpokeMs !== null && lastSpokeMs >= atMs;
    },
    path: () => learned,
    recentLevels: () => recentLevels.slice(),
  };
}
