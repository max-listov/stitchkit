/**
 * Whether a WHATWG `URL.hostname` names this machine: `localhost`, `127.0.0.0/8` or `[::1]`.
 * The URL parser has already canonicalised the host (`127.1` → `127.0.0.1`, `[0:0::1]` → `[::1]`),
 * so the check is exact; anything else — a trailing dot, a DNS name resolving to loopback — is not.
 * A loopback host is the only one a plain `http:` request may carry a credential to.
 */
export function isLoopbackHostname(hostname: string): boolean {
  return (
    hostname === 'localhost' ||
    hostname === '[::1]' ||
    /^127(?:\.\d{1,3}){3}$/u.test(hostname)
  );
}
