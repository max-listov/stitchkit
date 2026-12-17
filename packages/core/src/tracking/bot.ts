/**
 * Crawlers and monitors are not visitors. The pattern is the one two
 * consuming applications converged on; it includes `headlesschrome`, so an
 * agent's browser is a bot too — probe with a real user agent, set at browser
 * launch (a context override does not reach `sendBeacon`).
 *
 * Two words that hold a crawler's token belong to people: the CUBOT phone
 * brand (`bot` inside the model word) and Yandex's own search app
 * (`YandexSearch/…`), which a bare `yandex` would refuse. Both are excluded by
 * lookahead only — a lookbehind would not parse in an older Safari.
 *
 * A link preview is a fetch, not a visit: WhatsApp (`WhatsApp/2.x`), VK (`vkShare`) and Skype
 * (`SkypeUriPreview`) name no `bot`, so they are listed by name. A plain HTTP client (`curl`) is not
 * a crawler by this rule.
 */
export const DEFAULT_BOT_USER_AGENT_PATTERN =
  /\b(?!cubot(?:\b|_))\w*?bot|crawl|spider|slurp|mediapartners|facebookexternalhit|bingpreview|yandex(?!search\b)|baidu|duckduckbot|uptimerobot|pingdom|gtmetrix|pagespeed|lighthouse|headlesschrome|whatsapp\/|vkshare|skypeuripreview/i;

export function isBotUserAgent(
  userAgent: string | null | undefined,
  pattern: RegExp = DEFAULT_BOT_USER_AGENT_PATTERN,
): boolean {
  return userAgent ? pattern.test(userAgent) : false;
}
