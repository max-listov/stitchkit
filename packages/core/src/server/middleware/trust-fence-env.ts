/**
 * Declarative environment-to-TrustFence wiring without mixing client-IP
 * (`trustProxy`) or reading `X-Real-IP` (ADR 0151, ADR 0260, ADR 0340).
 */
import { createTrustFence, type TrustFence, type TrustFenceConfig } from './trust-fence';
import { readAuthority } from './trust-fence-config';

/** Environment variables consumed by {@link trustedBrowserAuthorities} and {@link createTrustFenceFromEnv}. */
export interface TrustFenceEnvInput {
  /** Comma-separated authorities this server answers on (`host` or `host:port`). */
  readonly TRUSTED_HOSTS?: string | undefined;
  /** Single or comma-separated browser origins (`http(s)://host[:port]`) allowed by CORS. */
  readonly CORS_ORIGIN?: string | undefined;
  /** Primary public web origin (`http(s)://host[:port]`) forwarding `/api/*` requests. */
  readonly PUBLIC_WEB_ORIGIN?: string | undefined;
  /** Additional comma-separated public web host authorities (`host` or `host:port`). */
  readonly PUBLIC_WEB_HOSTS?: string | undefined;
}

/** Additional options for {@link createTrustFenceFromEnv}. */
export interface TrustFenceFromEnvConfig extends Omit<TrustFenceConfig, 'trustedHosts'> {
  /**
   * When `true`, throw if `TRUSTED_HOSTS` is unset or blank instead of returning `undefined`
   * (recommended for non-local deployments). Default `false`.
   */
  readonly required?: boolean;
}

function parseOriginAuthority(raw: string, label: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new Error(`[stitchkit] ${label} contains an empty origin entry`);
  }
  if (trimmed.includes('*')) {
    throw new Error(
      `[stitchkit] ${label} must not contain wildcard origins (${JSON.stringify(trimmed)})`,
    );
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch (cause) {
    throw new Error(
      `[stitchkit] ${label} entry ${JSON.stringify(trimmed)} is not a valid URL origin`,
      {
        cause,
      },
    );
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(
      `[stitchkit] ${label} entry ${JSON.stringify(trimmed)} must use http: or https:`,
    );
  }
  if (
    url.pathname !== '/' ||
    url.search !== '' ||
    url.hash !== '' ||
    url.username !== '' ||
    url.password !== ''
  ) {
    throw new Error(
      `[stitchkit] ${label} entry ${JSON.stringify(trimmed)} must be a bare origin without path, query, hash, or credentials`,
    );
  }
  return url.host;
}

function parseCommaList(raw: string, label: string): string[] {
  const entries = raw.split(',').map((item) => item.trim());
  for (const entry of entries) {
    if (entry.length === 0) {
      throw new Error(`[stitchkit] ${label} contains an empty comma-separated entry`);
    }
  }
  return entries;
}

/**
 * Derive deduplicated browser authorities (`host[:port]`) from already-declared
 * deployment origin variables (`CORS_ORIGIN`, `PUBLIC_WEB_ORIGIN`, `PUBLIC_WEB_HOSTS`).
 *
 * Fails closed on malformed URLs, non-HTTP(S) schemes, wildcards, paths, or empty
 * comma-separated entries. Never reads `X-Real-IP` or `X-Forwarded-*` (ADR 0260, ADR 0340).
 */
export function trustedBrowserAuthorities(env: TrustFenceEnvInput): string[] {
  const authorities: string[] = [];
  if (env.CORS_ORIGIN !== undefined && env.CORS_ORIGIN.trim() !== '') {
    for (const entry of parseCommaList(env.CORS_ORIGIN, 'CORS_ORIGIN')) {
      authorities.push(parseOriginAuthority(entry, 'CORS_ORIGIN'));
    }
  }
  if (env.PUBLIC_WEB_ORIGIN !== undefined && env.PUBLIC_WEB_ORIGIN.trim() !== '') {
    authorities.push(parseOriginAuthority(env.PUBLIC_WEB_ORIGIN, 'PUBLIC_WEB_ORIGIN'));
  }
  if (env.PUBLIC_WEB_HOSTS !== undefined && env.PUBLIC_WEB_HOSTS.trim() !== '') {
    for (const entry of parseCommaList(env.PUBLIC_WEB_HOSTS, 'PUBLIC_WEB_HOSTS')) {
      if (!readAuthority(entry)) {
        throw new Error(
          `[stitchkit] PUBLIC_WEB_HOSTS entry ${JSON.stringify(entry)} is not a valid authority`,
        );
      }
      authorities.push(entry);
    }
  }
  return [...new Set(authorities)];
}

/**
 * Build a {@link TrustFence} directly from declarative environment lists
 * (`TRUSTED_HOSTS`, `CORS_ORIGIN`, `PUBLIC_WEB_ORIGIN`, `PUBLIC_WEB_HOSTS`),
 * forwarding every `TrustFenceConfig` option and logging refusals by default.
 *
 * Returns `undefined` when `TRUSTED_HOSTS` is unset unless `options.required` is `true`.
 * Completely independent of client-IP `trustProxy` (ADR 0260, ADR 0340).
 */
export function createTrustFenceFromEnv(
  env: TrustFenceEnvInput,
  options: TrustFenceFromEnvConfig = {},
): TrustFence | undefined {
  const rawHosts = env.TRUSTED_HOSTS;
  if (rawHosts === undefined || rawHosts.trim() === '') {
    if (options.required) {
      throw new Error(
        '[stitchkit] createTrustFenceFromEnv: `TRUSTED_HOSTS` is required when `required: true`.',
      );
    }
    return undefined;
  }

  const trustedHosts = parseCommaList(rawHosts, 'TRUSTED_HOSTS');
  const envOrigins = trustedBrowserAuthorities(env);
  const mergedOrigins = [...new Set([...envOrigins, ...(options.trustedOrigins ?? [])])];

  const onRefused =
    options.onRefused ??
    (options.logger
      ? undefined
      : (refusal: Parameters<NonNullable<TrustFenceConfig['onRefused']>>[0]) => {
          console.warn(
            `[stitchkit] refused ${refusal.lane} request: ${refusal.reason} (host ${refusal.host ?? 'absent'})`,
          );
        });

  return createTrustFence({
    trustedHosts,
    ...(mergedOrigins.length > 0 ? { trustedOrigins: mergedOrigins } : {}),
    ...(options.publicReads !== undefined ? { publicReads: options.publicReads } : {}),
    ...(options.capabilityWrites !== undefined
      ? { capabilityWrites: options.capabilityWrites }
      : {}),
    ...(options.strictWriteOrigin !== undefined
      ? { strictWriteOrigin: options.strictWriteOrigin }
      : {}),
    ...(options.allowNonBrowserBearer !== undefined
      ? { allowNonBrowserBearer: options.allowNonBrowserBearer }
      : {}),
    ...(options.allowNonBrowserSockets !== undefined
      ? { allowNonBrowserSockets: options.allowNonBrowserSockets }
      : {}),
    ...(options.logger !== undefined ? { logger: options.logger } : {}),
    ...(onRefused !== undefined ? { onRefused } : {}),
  });
}
