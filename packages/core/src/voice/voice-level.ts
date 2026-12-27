/**
 * PCM16 audio buffer conversions and band-limited RMS measurement for live voice channels.
 */

const tapsByFactor = new Map<number, Float64Array>();

/** Root-mean-square amplitude of signed 16-bit PCM samples normalized to `[0, 1]`. */
export function rmsOf(samples: Int16Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (const sample of samples) sum += sample * sample;
  return Math.sqrt(sum / samples.length) / 32768;
}

/** A Blackman-windowed sinc low-pass kernel at `1 / factor` of Nyquist, unity gain at DC. */
function lowPassTaps(factor: number): Float64Array {
  const cached = tapsByFactor.get(factor);
  if (cached) return cached;
  const length = 16 * factor + 1;
  const taps = new Float64Array(length);
  const middle = (length - 1) / 2;
  const cutoff = 0.9 / factor;
  let total = 0;
  for (let index = 0; index < length; index += 1) {
    const x = index - middle;
    const sinc = x === 0 ? cutoff : Math.sin(Math.PI * cutoff * x) / (Math.PI * x);
    const window =
      0.42 -
      0.5 * Math.cos((2 * Math.PI * index) / (length - 1)) +
      0.08 * Math.cos((4 * Math.PI * index) / (length - 1));
    taps[index] = sinc * window;
    total += sinc * window;
  }
  for (let index = 0; index < length; index += 1) {
    taps[index] = (taps[index] ?? 0) / total;
  }
  tapsByFactor.set(factor, taps);
  return taps;
}

/**
 * RMS level of `samples` as heard at `targetRate`: signals at a higher integer multiple are
 * low-passed by a windowed-sinc filter at the lower Nyquist first so energy above the far leg's
 * band does not distort echo comparisons.
 */
export function levelAt(
  samples: Int16Array,
  sampleRate: number,
  targetRate: number,
): number {
  const factor = Math.round(sampleRate / targetRate);
  if (factor <= 1) return rmsOf(samples);
  const taps = lowPassTaps(factor);
  const half = (taps.length - 1) / 2;
  let sum = 0;
  let count = 0;
  for (let at = 0; at < samples.length; at += factor) {
    let value = 0;
    for (let tap = 0; tap < taps.length; tap += 1) {
      const index = at + tap - half;
      if (index >= 0 && index < samples.length) {
        value += (taps[tap] ?? 0) * (samples[index] ?? 0);
      }
    }
    sum += value * value;
    count += 1;
  }
  return count === 0 ? 0 : Math.sqrt(sum / count) / 32768;
}

/** Interpret little-endian mono PCM16 bytes as signed 16-bit samples. */
export function pcm16Samples(bytes: Uint8Array): Int16Array {
  const count = Math.floor(bytes.byteLength / 2);
  if (bytes.byteOffset % 2 === 0) {
    return new Int16Array(bytes.buffer, bytes.byteOffset, count);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, count * 2);
  const out = new Int16Array(count);
  for (let index = 0; index < count; index += 1) {
    out[index] = view.getInt16(index * 2, true);
  }
  return out;
}

/** View signed 16-bit PCM samples as little-endian bytes without copying. */
export function pcm16Bytes(samples: Int16Array): Uint8Array {
  return new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
}
