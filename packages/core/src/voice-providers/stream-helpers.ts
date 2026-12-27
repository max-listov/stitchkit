import type { LiveStreamWebSocket } from '../voice/live-stream-contract';

/**
 * Shared internal helpers for accounted live voice provider streams (secret scrubbing,
 * transcript preservation across disconnects, base64 encoding, and bounded graceful close).
 */

/** Replace any raw or URI-encoded secret values in provider error text and bound length. */
export function scrubProviderSecrets(
  text: string,
  secrets: readonly string[],
  maxLength = 500,
): string {
  let out = text;
  for (const secret of secrets) {
    if (secret.length === 0) continue;
    out = out.replaceAll(secret, '[REDACTED]');
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret) out = out.replaceAll(encoded, '[REDACTED]');
  }
  return out.length > maxLength ? out.slice(0, maxLength) : out;
}

/** Read a header case-insensitively from a plain record. */
export function readHeaderCaseInsensitive(
  headers: Readonly<Record<string, string>>,
  name: string,
): string | undefined {
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value;
  }
  return undefined;
}

/** Extract a raw token from an `Authorization: Token <k>` / `Bearer <k>` header value. */
export function stripAuthScheme(value: string): string {
  return value.replace(/^(?:token|bearer)\s+/i, '').trim();
}

/** Collect all non-empty header values so they can be scrubbed from error messages. */
export function secretValuesOf(headers: Readonly<Record<string, string>>): string[] {
  const secrets: string[] = [];
  for (const value of Object.values(headers)) {
    const trimmed = value.trim();
    if (trimmed.length === 0) continue;
    secrets.push(trimmed);
    const bare = stripAuthScheme(trimmed);
    if (bare.length > 0 && bare !== trimmed) secrets.push(bare);
  }
  return secrets;
}

/** Preserve confirmed and in-flight transcript words so abrupt disconnects never drop heard text. */
export interface TranscriptPreserver {
  noteFinal(text: string): void;
  notePartial(text: string): void;
  text(): string;
}

/** Create a transcript preserver tracking finalized segments plus the latest interim partial. */
export function createTranscriptPreserver(): TranscriptPreserver {
  const finalSegments: string[] = [];
  let latestPartial = '';
  return {
    noteFinal(text: string): void {
      const trimmed = text.trim();
      if (trimmed.length > 0) finalSegments.push(trimmed);
      latestPartial = '';
    },
    notePartial(text: string): void {
      const trimmed = text.trim();
      if (trimmed.length > 0) latestPartial = trimmed;
    },
    text(): string {
      if (latestPartial.length === 0) return finalSegments.join(' ').trim();
      return [...finalSegments, latestPartial].join(' ').trim();
    },
  };
}

/** Encode binary bytes into a standard base64 string (Node/Bun server runtime). */
export function encodeBase64Bytes(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
}

/** Decode a base64 string into a fresh `Uint8Array` (Node/Bun server runtime). */
export function decodeBase64Bytes(text: string): Uint8Array {
  return Uint8Array.from(Buffer.from(text, 'base64'));
}

/** Typed provider-level error raised by ElevenLabs voice adapters (not a core `StitchErrorCode`). */
export class ElevenLabsProviderError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details?: Record<string, unknown>;

  constructor(
    code: string,
    options: {
      message: string;
      status: number;
      details?: Record<string, unknown>;
      cause?: unknown;
    },
  ) {
    super(options.message, 'cause' in options ? { cause: options.cause } : undefined);
    this.name = 'ElevenLabsProviderError';
    this.code = code;
    this.status = options.status;
    this.details = options.details;
  }
}

/** Close a WebSocket gracefully, forcing `ws.close(1000)` after `timeoutMs` if the peer stalls. */
export async function closeWebSocketGracefully(
  ws: LiveStreamWebSocket,
  closedDone: Promise<void>,
  timeoutMs: number,
  sendCloseFrame?: () => void,
): Promise<void> {
  if (ws.readyState === WebSocket.OPEN) {
    try {
      sendCloseFrame?.();
    } catch {
      // Force close below.
    }
    let forceTimer: ReturnType<typeof setTimeout> | null = null;
    const forced = new Promise<void>((resolve) => {
      forceTimer = setTimeout(() => {
        try {
          ws.close(1000);
        } catch {
          // Already closing or closed.
        }
        resolve();
      }, timeoutMs);
    });
    await Promise.race([closedDone, forced]);
    if (forceTimer !== null) clearTimeout(forceTimer);
    return;
  }
  try {
    ws.close(1000);
  } catch {
    // Already closed.
  }
}
