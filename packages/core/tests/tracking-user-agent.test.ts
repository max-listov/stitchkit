import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import {
  describeUserAgent,
  type UserAgentDescription,
  UserAgentDescriptionSchema,
  UserAgentDeviceTypeSchema,
} from '../src/entrypoints/tracking/user-agent';
import { isBotUserAgent } from '../src/tracking/bot';
import { BROWSER_RULES } from '../src/tracking/user-agent/browser-rules';
import { BRAND_DEVICE_RULES } from '../src/tracking/user-agent/device-brands';
import { MIXED_DEVICE_RULES } from '../src/tracking/user-agent/device-mixed';
import { OTHER_DEVICE_RULES } from '../src/tracking/user-agent/device-others';
import { OS_RULES } from '../src/tracking/user-agent/os-rules';
import { type Rule, readableUserAgent } from '../src/tracking/user-agent/rules';

/*
 * The spellings applications stored come from ua-parser-js 2.0.11, recorded once
 * per public user agent in the corpus. A description must write the same values
 * — a different spelling splits every report grouped by it — except for the
 * fields an entry lists as known to differ.
 */

const Nullable = z.string().nullable();
const CorpusSchema = z.object({
  entries: z.array(
    z.object({
      source: z.string(),
      ua: z.string(),
      expected: z.object({
        browser: z.object({ name: Nullable, version: Nullable }),
        os: z.object({ name: Nullable, version: Nullable }),
        device: z.object({ type: Nullable, vendor: Nullable, model: Nullable }),
      }),
      differs: z.array(z.string()).optional(),
    }),
  ),
});
const corpus = CorpusSchema.parse(
  JSON.parse(readFileSync(`${import.meta.dir}/fixtures/user-agent-corpus.json`, 'utf8')),
);

type Entry = z.infer<typeof CorpusSchema>['entries'][number];

function fieldsOf(description: Entry['expected']): Record<string, string | null> {
  return {
    'browser.name': description.browser.name,
    'browser.version': description.browser.version,
    'os.name': description.os.name,
    'os.version': description.os.version,
    'device.type': description.device.type,
    'device.vendor': description.device.vendor,
    'device.model': description.device.model,
  };
}

describe('describeUserAgent writes the values applications stored', () => {
  test('every corpus entry equals 2.0.11 outside the fields it lists as different', () => {
    const mismatches: string[] = [];
    for (const entry of corpus.entries) {
      const stored = fieldsOf(entry.expected);
      const described = fieldsOf(describeUserAgent(entry.ua));
      const differs = new Set(entry.differs ?? []);
      for (const [field, value] of Object.entries(stored)) {
        const same = described[field] === value;
        if (same === differs.has(field)) {
          mismatches.push(
            `${field}: ${JSON.stringify(value)} → ${JSON.stringify(described[field])} (${entry.ua})`,
          );
        }
      }
    }
    expect(mismatches).toEqual([]);
  });

  test('the corpus measures 1086 of 1176 user agents equal in every field', () => {
    expect(corpus.entries.length).toBe(1176);
    expect(corpus.entries.filter((entry) => entry.differs === undefined)).toHaveLength(
      1086,
    );
  });

  test.each([
    [
      'macOS',
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36',
      (d: UserAgentDescription) => [d.os.name, d.os.major, d.device.type],
      ['macOS', '10', null],
    ],
    [
      'Mobile Chrome on a phone',
      'Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36',
      (d: UserAgentDescription) => [d.browser.name, d.device.type, d.device.vendor],
      ['Mobile Chrome', 'mobile', 'Samsung'],
    ],
    [
      'Chrome on a tablet',
      'Mozilla/5.0 (Linux; Android 14; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36',
      (d: UserAgentDescription) => [d.browser.name, d.device.type],
      ['Chrome', 'tablet'],
    ],
    [
      'Mobile Firefox on iOS',
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/143.0 Mobile/15E148 Safari/605.1.15',
      (d: UserAgentDescription) => [d.browser.name, d.os.name],
      ['Mobile Firefox', 'iOS'],
    ],
    [
      'Mobile Safari',
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Mobile/15E148 Safari/604.1',
      (d: UserAgentDescription) => [d.browser.name, d.os.version],
      ['Mobile Safari', '18.6'],
    ],
    [
      'the iOS release past the frozen 18',
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1',
      (d: UserAgentDescription) => [d.os.name, d.os.version],
      ['iOS', '26.0'],
    ],
    [
      'Chrome OS',
      'Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36',
      (d: UserAgentDescription) => [d.os.name],
      ['Chrome OS'],
    ],
    [
      'Chrome WebView',
      'Mozilla/5.0 (Linux; Android 14; SM-S918B Build/UP1A.231005.007; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/141.0.0.0 Mobile Safari/537.36 Telegram-Android/11.5.0 (Samsung SM-S918B; Android 14; SDK 34; HIGH)',
      (d: UserAgentDescription) => [d.browser.name, d.browser.major],
      ['Chrome WebView', '141'],
    ],
    [
      'Windows by its release',
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36 Edg/141.0.0.0',
      (d: UserAgentDescription) => [d.browser.name, d.os.name, d.os.version],
      ['Edge', 'Windows', '10'],
    ],
    [
      'a headset as xr',
      'Mozilla/5.0 (Linux; Android 12; Quest 3) AppleWebKit/537.36 (KHTML, like Gecko) OculusBrowser/38.0.0.0 SamsungBrowser/4.0 Chrome/132.0.0.0 VR Safari/537.36',
      (d: UserAgentDescription) => [d.device.type, d.device.model],
      ['xr', 'Quest 3'],
    ],
    [
      'Windows Phone without its OS suffix',
      'Mozilla/4.0 (compatible; MSIE 7.0; Windows Phone OS 7.0; Trident/3.1; IEMobile/7.0; DELL; Venue Pro)',
      (d: UserAgentDescription) => [d.os.name, d.os.version],
      ['Windows Phone', '7.0'],
    ],
  ])('%s', (_name, userAgent, pick, expected) => {
    expect(pick(describeUserAgent(userAgent))).toEqual(expected);
  });

  test('an empty header describes nothing and names no form factor', () => {
    expect(describeUserAgent('')).toEqual({
      browser: { name: null, version: null, major: null },
      os: { name: null, version: null, major: null },
      device: { type: null, vendor: null, model: null },
      bot: false,
    });
  });

  test('a major is the version up to its first dot, as applications store it', () => {
    const majorOf = (version: string | null) => version?.split('.')[0] || null;
    let compared = 0;
    for (const entry of corpus.entries) {
      const { browser, os } = describeUserAgent(entry.ua);
      expect([browser.major, os.major]).toEqual([
        majorOf(browser.version),
        majorOf(os.version),
      ]);
      if (browser.version !== null && /[^\d.]/.test(browser.version)) compared++;
    }
    expect(compared).toBeGreaterThan(0);
    expect(
      describeUserAgent(
        'Mozilla/5.0 (X11; Linux x86_64; rv:11.0b2) Gecko/20100101 Firefox/11.0b2',
      ).browser,
    ).toEqual({ name: 'Firefox', version: '11.0b2', major: '11' });
  });

  test('a header past 500 characters is read up to them', () => {
    const padding = 'x'.repeat(500);
    expect(describeUserAgent(`${padding} Firefox/143.0`).browser.name).toBeNull();
    expect(describeUserAgent(`Firefox/143.0 ${padding}`).browser.name).toBe('Firefox');
  });

  test('every description is the declared schema', () => {
    for (const entry of corpus.entries) {
      expect(UserAgentDescriptionSchema.parse(describeUserAgent(entry.ua))).toEqual(
        describeUserAgent(entry.ua),
      );
    }
  });
});

describe('bot is what isBotUserAgent decides, beside the form factor', () => {
  test('bot is true exactly when isBotUserAgent refuses the header', () => {
    const disagreements = corpus.entries
      .filter((entry) => describeUserAgent(entry.ua).bot !== isBotUserAgent(entry.ua))
      .map((entry) => entry.ua);
    expect(disagreements).toEqual([]);
    expect(
      corpus.entries.filter((entry) => isBotUserAgent(entry.ua)).length,
    ).toBeGreaterThan(5);
  });

  test('a bot token past 500 characters still makes a bot', () => {
    const userAgent = `Mozilla/5.0 (Windows NT 10.0) Chrome/141.0.0.0 ${'x'.repeat(500)} Googlebot/2.1`;
    expect(isBotUserAgent(userAgent)).toBe(true);
    expect(describeUserAgent(userAgent).bot).toBe(true);
  });

  test.each([
    [
      'a CUBOT phone',
      'Mozilla/5.0 (Linux; Android 10; CUBOT X30) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36',
    ],
    [
      'the YandexSearch WebView',
      'Mozilla/5.0 (Linux; Android 14; SM-S918B Build/UP1A.231005.007; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/141.0.0.0 Mobile Safari/537.36 YandexSearch/25.81',
    ],
  ])('%s is a person on a phone', (_name, userAgent) => {
    expect(describeUserAgent(userAgent)).toMatchObject({
      bot: false,
      device: { type: 'mobile' },
    });
  });

  test('a crawler that names a phone keeps its form factor beside bot', () => {
    const userAgent =
      'Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';
    expect(describeUserAgent(userAgent)).toMatchObject({
      bot: true,
      device: { type: 'mobile' },
    });
  });

  test('curl names neither a bot nor a form factor', () => {
    expect(describeUserAgent('curl/8.5.0')).toMatchObject({
      bot: false,
      device: { type: null },
    });
  });
});

test('every form factor a device rule names is declared', () => {
  const named = new Set<string>();
  for (const rule of [
    ...BRAND_DEVICE_RULES,
    ...MIXED_DEVICE_RULES,
    ...OTHER_DEVICE_RULES,
  ]) {
    for (const take of rule.takes) {
      if (typeof take !== 'string' && take.field === 'type' && 'value' in take)
        named.add(take.value);
    }
  }
  expect([...named].sort()).toEqual([
    'console',
    'embedded',
    'mobile',
    'smarttv',
    'tablet',
    'wearable',
  ]);
  for (const type of named)
    expect(UserAgentDeviceTypeSchema.safeParse(type).success).toBe(true);
});

/** Patterns no user agent can reach first, each with the reason. */
const UNREACHABLE_PATTERNS = new Map([
  [
    String(/(dell) (strea[kpr\d ]*[\dko])/i),
    'the brand rule before it takes every `dell`, as in UAParser.js 1.0.42',
  ],
]);

/** The patterns that are the first match for no corpus string. */
function unreachedPatterns(rules: readonly Rule<string>[]): string[] {
  const reached = new Set<RegExp>();
  for (const entry of corpus.entries) {
    const userAgent = readableUserAgent(entry.ua);
    const first = rules
      .flatMap((rule) => rule.patterns)
      .find((pattern) => pattern.test(userAgent));
    if (first !== undefined) reached.add(first);
  }
  return rules
    .flatMap((rule) => rule.patterns)
    .filter(
      (pattern) => !reached.has(pattern) && !UNREACHABLE_PATTERNS.has(String(pattern)),
    )
    .map(String);
}

test.each([
  ['browser', BROWSER_RULES],
  ['OS', OS_RULES],
  ['device', [...BRAND_DEVICE_RULES, ...MIXED_DEVICE_RULES, ...OTHER_DEVICE_RULES]],
] as const)('every %s pattern is the first match for a corpus string', (_name, rules) => {
  expect(unreachedPatterns(rules)).toEqual([]);
});

test('an unreachable pattern is listed only while it is in the tables', () => {
  const patterns = new Set(
    [...BRAND_DEVICE_RULES, ...MIXED_DEVICE_RULES, ...OTHER_DEVICE_RULES].flatMap(
      (rule) => rule.patterns.map(String),
    ),
  );
  for (const pattern of UNREACHABLE_PATTERNS.keys())
    expect(patterns.has(pattern)).toBe(true);
});
