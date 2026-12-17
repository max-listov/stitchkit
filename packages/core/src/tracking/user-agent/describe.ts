/**
 * What a User-Agent header says about the browser, the OS and the device.
 *
 * A pure function of the string, the same in a browser and on a server: the
 * rules are StitchKit's own, ported from the MIT line of UAParser.js, and they
 * write the spellings applications already store (`macOS`, `Mobile Chrome`,
 * `Chrome WebView`, no type when none is named). `bot` is what
 * `isBotUserAgent` decides — bot detection has one owner. → ADR 0368.
 */
import { isBotUserAgent } from '../bot';
import { describeBrowser } from './browser';
import { describeDevice } from './device';
import { describeOs } from './os';
import { readableUserAgent } from './rules';
import type { UserAgentDescription } from './schema';

/**
 * The version up to its first dot, as applications store a major — the same
 * rule for the browser and the OS.
 */
function majorOf(version: string | null): string | null {
  return version?.split('.')[0] || null;
}

export function describeUserAgent(userAgent: string): UserAgentDescription {
  const readable = readableUserAgent(userAgent);
  const browser = describeBrowser(readable);
  const os = describeOs(readable);
  return {
    browser: { ...browser, major: majorOf(browser.version) },
    os: { ...os, major: majorOf(os.version) },
    device: describeDevice(readable),
    bot: isBotUserAgent(userAgent),
  };
}
