import { BROWSER_RULES } from './browser-rules';
import { matchRules } from './rules';
import type { UserAgentDescription } from './schema';

/**
 * Browsers whose phone edition is stored under a name of its own: Chrome with
 * `Mobile` after its version, Firefox on iOS or naming a phone or a tablet, and
 * Safari naming a phone.
 */
const MOBILE_EDITIONS: ReadonlyMap<string, RegExp> = new Map([
  ['Chrome', /\b(?:chrome|crios|crmo)\/[\w.]+ mobile\b/i],
  ['Firefox', /\bfxios\/|\b(?:mobile|tablet)\b.*\bfirefox\//i],
  ['Safari', /\bmobile\b/i],
]);

function nameOf(name: string | undefined, userAgent: string): string | null {
  if (name === undefined) return null;
  return MOBILE_EDITIONS.get(name)?.test(userAgent) ? `Mobile ${name}` : name;
}

export function describeBrowser(
  userAgent: string,
): Pick<UserAgentDescription['browser'], 'name' | 'version'> {
  const found = matchRules(userAgent, BROWSER_RULES);
  return { name: nameOf(found.name, userAgent), version: found.version ?? null };
}
