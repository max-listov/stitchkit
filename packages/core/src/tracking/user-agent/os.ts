import { OS_RULES } from './os-rules';
import { matchRules } from './rules';
import type { UserAgentDescription } from './schema';

/** OS names a user agent spells in its own words, as applications store them. */
const STORED_NAMES: ReadonlyMap<string, string> = new Map([
  ['Windows Phone OS', 'Windows Phone'],
]);

/**
 * Safari 26 on iOS keeps the OS version in the user agent frozen at 18 and
 * names the release in its own version
 * (https://webkit.org/blog/17333/webkit-features-in-safari-26-0/#update-to-ua-string).
 */
const FROZEN_IOS_VERSION = /^18(?:\.|$)/;
const SAFARI_RELEASE = /\) Version\/((\d+)[\d.]*)/;
const FIRST_RELEASE_PAST_THE_FREEZE = 26;

function versionOf(
  name: string | null,
  version: string | undefined,
  userAgent: string,
): string | null {
  if (version === undefined) return null;
  if (name !== 'iOS' || !FROZEN_IOS_VERSION.test(version)) return version;
  const release = SAFARI_RELEASE.exec(userAgent);
  if (release?.[1] && Number(release[2]) >= FIRST_RELEASE_PAST_THE_FREEZE)
    return release[1];
  return version;
}

export function describeOs(
  userAgent: string,
): Pick<UserAgentDescription['os'], 'name' | 'version'> {
  const found = matchRules(userAgent, OS_RULES);
  const name =
    found.name === undefined ? null : (STORED_NAMES.get(found.name) ?? found.name);
  return { name, version: versionOf(name, found.version, userAgent) };
}
