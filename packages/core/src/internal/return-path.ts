/**
 * Keep a post-auth return target on the current origin, or fall back to the
 * caller's trusted default. Shared by `stitchkit/oauth` (browser) and
 * `stitchkit/server` (`createOAuthTransactionCookie`) without a cross-part edge.
 */

/** Keep a return target on the current origin, or use the caller's trusted fallback. */
export function safeInternalReturnPath(
  candidate: string | null | undefined,
  fallback: string,
): string {
  const hasAsciiControl = [...(candidate ?? '')].some((character) => {
    const code = character.charCodeAt(0);
    return code <= 0x1f || code === 0x7f;
  });
  if (
    !candidate?.startsWith('/') ||
    candidate.startsWith('//') ||
    candidate.includes('\\') ||
    hasAsciiControl
  ) {
    return fallback;
  }
  return candidate;
}
