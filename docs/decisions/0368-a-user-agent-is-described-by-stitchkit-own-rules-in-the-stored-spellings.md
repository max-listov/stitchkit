---
title: "ADR 0368 — A User-Agent is described by StitchKit's own rules, in the stored spellings"
description: "describeUserAgent in stitchkit/tracking/user-agent runs rules ported from the MIT line of UAParser.js and writes the values applications already stored from the AGPL line; a crawler is what isBotUserAgent refuses."
type: decision
status: accepted
created: 2026-12-17
updated: 2026-12-17
---

# ADR 0368 — A User-Agent is described by StitchKit's own rules, in the stored spellings

**Relations:** Serves **I8** (one owner for describing an agent and one for refusing a crawler) and
**I14** (a new entrypoint starts evolving).

## Context

Consuming projects parse User-Agent strings for visits, referrals, push channels and session lists, on
the server and in the browser, with `ua-parser-js` 2.x. Its 2.x line is licensed AGPL-3.0-or-later and
ends up in commercial browser bundles. Its 1.x line is MIT and still patched (1.0.42, 2026-12-03).

Two facts shaped the decision:

- **The parser's spelling is stored data.** Projects write `browserName`, `osName`, majors
  (`version.split('.')[0]`) and a device type into analytics columns and group reports by them — some
  with `type ?? 'desktop'`, others keeping an absent type as `null` on purpose; one rebuilds a report by
  parsing stored strings again. 1.x spells several values differently from 2.x (`Mac OS` against
  `macOS`, `Chrome` against `Mobile Chrome` on a phone, `Chromium OS` against `Chrome OS`), and Safari 26
  on iOS freezes the OS version in the string at 18
  ([WebKit](https://webkit.org/blog/17333/webkit-features-in-safari-26-0/#update-to-ua-string)), which
  2.x reads from the Safari version. A parser with other spellings splits every grouped report.
- **Bot detection already has an owner.** `isBotUserAgent` (exported by `stitchkit/tracking/server`,
  its pattern in the browser-safe `src/tracking/bot.ts`) decides what is not a visitor; a second bot rule
  inside a parser would disagree with it.

## Decision

1. `stitchkit/tracking/user-agent` (evolving, browser and server) exports `describeUserAgent(ua)`, which
   returns `{ browser: { name, version, major }, os: { name, version, major }, device: { type, vendor,
   model }, bot }` with `null` for a value the string does not carry, and the Zod schemas of that shape.
   A major is the version up to its first dot (`version.split('.')[0] || null`), the rule every storing
   project applies to both versions.
2. **The rules are StitchKit's own**, ported from UAParser.js 1.0.42 into a typed rule shape
   (`src/tracking/user-agent/`), split by meaning: matching, browser, OS, and three device tables. The MIT
   copyright and permission notice stays in each ported file, once in a bundle as a legal comment, and in
   the package `LICENSE`. There is no peer: the function is pure, synchronous and loads no `zod`
   (about 9 KB gzip in a browser bundle).
3. **The values are the spellings already stored**, written at the source: `macOS`, `Chrome OS`,
   `Windows Phone`, `Mobile Chrome` / `Mobile Firefox` / `Mobile Safari` by the phone edition, the iOS
   release past the frozen 18, `xr` for a headset and Glass, and `null` when the agent names no form factor — as
   2.x stores it; a default such as `desktop` is the application's.
4. **`bot` is `true` exactly when `isBotUserAgent` refuses the header**, read on the whole header. It is a
   flag beside the form factor, not one of them: a crawler that names a phone stays `mobile`. The bot
   pattern must not refuse people: it skips `bot` inside the CUBOT phone brand and `yandex` in Yandex's
   own search app, with lookahead only, so it still parses in an older browser.
5. **The proof is a corpus, not a promise of parity.** `tests/fixtures/user-agent-corpus.json` holds 1,176
   public user agents (the 1.0.42 browser, OS and device fixtures, current browsers, crawlers and people a
   crawler pattern could mistake) with the values `ua-parser-js` 2.0.11 gives them, recorded once outside
   this repository; 2.x is never a dependency, only its output is. 1,086 entries equal 2.0.11 in every
   field it writes; the other 90 list the fields that differ (devices 2.x learned after 1.x, Windows CE
   and Pico OS names, Safari versions of exotic agents). Every rule pattern is the first match for at least
   one entry, so a broken pattern turns a test red; the one pattern no string can reach first is listed
   with its reason.

## Consequences

- A project drops `ua-parser-js` and its AGPL line, and new rows keep the spellings of old ones.
- The rules know what 1.0.42 knew. A device or browser that only a later parser recognises comes as a
  new rule with a corpus entry; the corpus lists every known difference, so a change shows as one.
- A project that stored `desktop` for no form factor writes `device.type ?? 'desktop'` itself; one that
  keeps unknown apart stores the `null`.
- `curl` and other clients the bot pattern does not name have `bot: false`; widening the pattern is a
  change of `isBotUserAgent`, and the description follows it.
- The Web Vitals collector keeps its own `Mobi|Android` test for its `mobile`/`desktop` bucket: it runs
  in every page, and the device rules would add about 9 KB there for a two-value answer.

## Alternatives considered

- **`ua-parser-js` 1.x as an optional peer** behind a spelling layer. Rejected: a second package in every
  project for a pure function, a peer that reads `navigator` when the string is the page's own and
  falls back to it for an empty string, and no control over the rules the corpus measures.
- **`bowser`** (MIT). Rejected: no device vendor or model, no WebView, other names than the stored ones.
- **Rules written from scratch.** Rejected: the 1.x tables are the measured base the stored data grew
  from; a new engine would start with no corpus behind it.
