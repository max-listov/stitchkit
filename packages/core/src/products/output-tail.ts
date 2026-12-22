/** The end of what a script printed, bounded: the installer's last line and the last complaint. */

/** What is kept of an installer's output; its answer is the last line. */
const INSTALLER_TAIL_CHARACTERS = 64 * 1024;

export interface OutputTail {
  readonly push: (bytes: Uint8Array, channel: 'stdout' | 'stderr') => string;
  stdout(): string;
  /** The last line of stdout with anything on it. */
  lastLine(): string | null;
  /** The last line of stderr with anything on it: by contract, why the installer refused. */
  lastError(): string | null;
}

function lastLineOf(text: string): string | null {
  const lines = text.split('\n').filter((line) => line.trim() !== '');
  return lines.at(-1)?.trim() ?? null;
}

export function createOutputTail(maxCharacters = INSTALLER_TAIL_CHARACTERS): OutputTail {
  const kept = { stdout: '', stderr: '' };
  const decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };
  return {
    push(bytes, channel) {
      const text = decoders[channel].decode(bytes, { stream: true });
      kept[channel] = (kept[channel] + text).slice(-maxCharacters);
      return text;
    },
    stdout: () => kept.stdout,
    lastLine: () => lastLineOf(kept.stdout),
    lastError: () => lastLineOf(kept.stderr),
  };
}
