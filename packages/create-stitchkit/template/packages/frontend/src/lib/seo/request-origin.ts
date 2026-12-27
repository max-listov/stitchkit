import { webHosts } from '@app/config/addresses';
import { headers } from 'next/headers';
import { env } from '@/env';

/**
 * The public origin this response is being served on.
 *
 * Derived from the REQUEST, never from the build. An absolute address read at
 * build time is frozen into the artifact: prerendering `robots.txt` and
 * `sitemap.xml` with one origin would prevent that build from serving a second
 * address correctly. Reading the request makes one artifact
 * correct at every address it is ever routed to.
 *
 * **The request is not trusted on its own.** `x-forwarded-host` is set by
 * whoever is in front of this process, and a request that reaches the role
 * directly can set it too. An unchecked value would put an attacker's host into
 * canonical URLs, the sitemap and OG metadata — the artifact would be portable
 * and also forgeable. So a forwarded host is honoured only when it is one the
 * deployment serves: `PUBLIC_WEB_HOSTS` lists several, `WEB_PUBLIC_URL` states a
 * single one, and with neither the names of this machine are the whole list.
 *
 * All are read at RUNTIME (no `NEXT_PUBLIC_` prefix, so nothing is substituted
 * at build time).
 */
export async function requestOrigin(): Promise<string> {
  if (env.WEB_PUBLIC_URL && env.PUBLIC_WEB_HOSTS === undefined) {
    return new URL(env.WEB_PUBLIC_URL).origin;
  }

  const incoming = await headers();
  const host = firstValue(incoming.get('x-forwarded-host') ?? incoming.get('host'));
  if (!host) {
    throw new Error(
      'Cannot determine the public origin: the request carried no Host header. Set WEB_PUBLIC_URL.',
    );
  }
  // No wildcard: a deployment that answers for any host has no canonical origin,
  // and every answer this module gives is one.
  if (!webHosts(env).includes(host.toLowerCase())) {
    throw new Error(
      `Refusing to answer for host "${host}": this deployment does not serve it. Set WEB_PUBLIC_URL for a single address, or PUBLIC_WEB_HOSTS for several.`,
    );
  }
  return new URL(`${protocolOf(incoming.get('x-forwarded-proto'))}://${host}`).origin;
}

/**
 * The scheme this response is being served over.
 *
 * Only two are possible, and anything else is a misconfigured proxy or a
 * forgery — both of which must be seen, not normalised. Mapping every unknown
 * value to `http` would turn `ftp`, `javascript` and a truncated header into a
 * plausible origin and put an unverified value into canonical URLs.
 *
 * A missing header is not a failure: a deployment reached directly has no
 * forwarding layer, and `http` is then the truth.
 */
function protocolOf(header: string | null): 'http' | 'https' {
  const forwarded = firstValue(header)?.toLowerCase();
  if (forwarded === undefined) return 'http';
  if (forwarded === 'http' || forwarded === 'https') return forwarded;
  throw new Error(
    `Refusing to answer for forwarded protocol "${forwarded}": x-forwarded-proto must be http or https. Fix the proxy, or set WEB_PUBLIC_URL to state the public origin outright.`,
  );
}

/** A forwarded header may carry the whole proxy chain — the first hop is ours. */
function firstValue(header: string | null): string | undefined {
  return header?.split(',')[0]?.trim() || undefined;
}
