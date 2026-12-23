import { isSecretKeyName, maskSecretShapes } from './secret-shapes';

const MAX_ERROR_MESSAGE_CHARS = 1024;

/**
 * Truncate a UTF-16 string to at most `maxChars` code units (including the
 * trailing ellipsis when truncated) without splitting a surrogate pair.
 */
export function truncateSurrogateSafe(text: string, maxChars: number): string {
  if (!Number.isFinite(maxChars))
    return maxChars === Number.POSITIVE_INFINITY ? text : '';
  const limit = Math.floor(maxChars);
  if (limit <= 0) return '';
  if (text.length <= limit) return text;
  if (limit === 1) return '…';
  let end = limit - 1;
  while (end > 0) {
    const last = text.charCodeAt(end - 1);
    if (last < 0xd800 || last > 0xdbff) break;
    end -= 1;
  }
  return `${text.slice(0, end)}…`;
}

export function stripControlChars(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    const isDisallowed =
      code <= 0x08 ||
      code === 0x0b ||
      code === 0x0c ||
      (code >= 0x0e && code <= 0x1f) ||
      code === 0x7f;
    out += isDisallowed ? ' ' : raw[i];
  }
  return out;
}

/**
 * Redact credentials — every shape `maskSecretShapes` knows, read as untrusted
 * text: bearer and basic values, provider keys, JWTs, secret-named assignments
 * (plain or JSON), URL userinfo, query strings and fragments — and control
 * characters before storing or returning provider error text (I12/I13).
 */
export function redactProviderFailureText(
  raw: string,
  maxChars = MAX_ERROR_MESSAGE_CHARS,
): string {
  const cleaned = maskSecretShapes(stripControlChars(raw), {
    mask: '[REDACTED]',
    isSecretName: isSecretKeyName,
    untrusted: true,
  }).trim();
  return truncateSurrogateSafe(cleaned, maxChars);
}
