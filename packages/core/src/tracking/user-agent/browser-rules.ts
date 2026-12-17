/*
 * The browser rules are ported from UAParser.js 1.0.42
 * (https://github.com/faisalman/ua-parser-js/tree/1.0.42) and rewritten into
 * StitchKit's rule shape.
 *
 * MIT License
 *
 * Copyright (c) 2012-2025 Faisal Salman <f@faisalman.com>
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

import { type LookupTable, type Rule, ruleKit } from './rules';

export type BrowserField = 'name' | 'version';

const { rule, fixed, replaced, lookedUp } = ruleKit<BrowserField>();

/** Safari before 3.0 carries its WebKit build, not its version. */
const OLD_SAFARI_VERSIONS: LookupTable = {
  entries: [
    ['1.0', ['/8']],
    ['1.2', ['/1']],
    ['1.3', ['/3']],
    ['2.0', ['/412']],
    ['2.0.2', ['/416']],
    ['2.0.3', ['/417']],
    ['2.0.4', ['/419']],
    [null, ['/']],
  ],
};

export const BROWSER_RULES: readonly Rule<BrowserField>[] = [
  rule(
    [
      /\b(?:crmo|crios)\/([\w.]+)/i, // Chrome for Android/iOS
    ],
    'version',
    fixed('name', 'Chrome'),
  ),
  rule(
    [
      /edg(?:e|ios|a)?\/([\w.]+)/i, // Microsoft Edge
    ],
    'version',
    fixed('name', 'Edge'),
  ),
  rule(
    [
      /(opera mini)\/([-\w.]+)/i, // Opera Mini
      /(opera [mobiletab]{3,6})\b.+version\/([-\w.]+)/i, // Opera Mobi/Tablet
      /(opera)(?:.+version\/|[/ ]+)([\w.]+)/i, // Opera
    ],
    'name',
    'version',
  ),
  rule(
    [
      /opios[/ ]+([\w.]+)/i, // Opera mini on iphone >= 8.0
    ],
    'version',
    fixed('name', 'Opera Mini'),
  ),
  rule(
    [
      /\bop(?:rg)?x\/([\w.]+)/i, // Opera GX
    ],
    'version',
    fixed('name', 'Opera GX'),
  ),
  rule(
    [
      /\bopr\/([\w.]+)/i, // Opera Webkit
    ],
    'version',
    fixed('name', 'Opera'),
  ),
  rule(
    [
      /\bb[ai]*d(?:uhd|[ub]*[aekoprswx]{5,6})[/ ]?([\w.]+)/i, // Baidu
    ],
    'version',
    fixed('name', 'Baidu'),
  ),
  rule(
    [
      /\b(?:mxbrowser|mxios|myie2)\/?([-\w.]*)\b/i, // Maxthon
    ],
    'version',
    fixed('name', 'Maxthon'),
  ),
  rule(
    [
      /(kindle)\/([\w.]+)/i, // Kindle
      /(lunascape|maxthon|netfront|jasmine|blazer|sleipnir)[/ ]?([\w.]*)/i,
      /(avant|iemobile|slim(?:browser|boat|jet))[/ ]?([\d.]*)/i, // Avant/IEMobile/SlimBrowser/SlimBoat/Slimjet
      /(?:ms|\()(ie) ([\w.]+)/i, // Internet Explorer
      /(flock|rockmelt|midori|epiphany|silk|skyfire|ovibrowser|bolt|iron|vivaldi|iridium|phantomjs|bowser|qupzilla|falkon|rekonq|puffin|brave|whale(?!.+naver)|qqbrowserlite|duckduckgo|klar|helio|(?=comodo_)?dragon)\/([-\w.]+)/i,
      /(heytap|ovi|115)browser\/([\d.]+)/i, // HeyTap/Ovi/115
      /(weibo)__([\d.]+)/i, // Weibo
    ],
    'name',
    'version',
  ),
  rule(
    [
      /quark(?:pc)?\/([-\w.]+)/i, // Quark
    ],
    'version',
    fixed('name', 'Quark'),
  ),
  rule(
    [
      /\bddg\/([\w.]+)/i, // DuckDuckGo
    ],
    'version',
    fixed('name', 'DuckDuckGo'),
  ),
  rule(
    [
      /(?:\buc? ?browser|(?:juc.+)ucweb)[/ ]?([\w.]+)/i, // UCBrowser
    ],
    'version',
    fixed('name', 'UCBrowser'),
  ),
  rule(
    [
      /microm.+\bqbcore\/([\w.]+)/i, // WeChat Desktop for Windows Built-in Browser
      /\bqbcore\/([\w.]+).+microm/i,
      /micromessenger\/([\w.]+)/i, // WeChat
    ],
    'version',
    fixed('name', 'WeChat'),
  ),
  rule(
    [
      /konqueror\/([\w.]+)/i, // Konqueror
    ],
    'version',
    fixed('name', 'Konqueror'),
  ),
  rule(
    [
      /trident.+rv[: ]([\w.]{1,9})\b.+like gecko/i, // IE11
    ],
    'version',
    fixed('name', 'IE'),
  ),
  rule(
    [
      /ya(?:search)?browser\/([\w.]+)/i, // Yandex
    ],
    'version',
    fixed('name', 'Yandex'),
  ),
  rule(
    [
      /slbrowser\/([\w.]+)/i, // Smart Lenovo Browser
    ],
    'version',
    fixed('name', 'Smart Lenovo Browser'),
  ),
  rule(
    [
      /(avast|avg)\/([\w.]+)/i, // Avast/AVG Secure Browser
    ],
    replaced('name', /(.+)/, '$1 Secure Browser'),
    'version',
  ),
  rule(
    [
      /\bfocus\/([\w.]+)/i, // Firefox Focus
    ],
    'version',
    fixed('name', 'Firefox Focus'),
  ),
  rule(
    [
      /\bopt\/([\w.]+)/i, // Opera Touch
    ],
    'version',
    fixed('name', 'Opera Touch'),
  ),
  rule(
    [
      /coc_coc\w+\/([\w.]+)/i, // Coc Coc Browser
    ],
    'version',
    fixed('name', 'Coc Coc'),
  ),
  rule(
    [
      /dolfin\/([\w.]+)/i, // Dolphin
    ],
    'version',
    fixed('name', 'Dolphin'),
  ),
  rule(
    [
      /coast\/([\w.]+)/i, // Opera Coast
    ],
    'version',
    fixed('name', 'Opera Coast'),
  ),
  rule(
    [
      /miuibrowser\/([\w.]+)/i, // MIUI Browser
    ],
    'version',
    fixed('name', 'MIUI Browser'),
  ),
  rule(
    [
      /fxios\/([\w.-]+)/i, // Firefox for iOS
    ],
    'version',
    fixed('name', 'Firefox'),
  ),
  rule(
    [
      /\bqihoobrowser\/?([\w.]*)/i, // 360
    ],
    'version',
    fixed('name', '360'),
  ),
  rule(
    [
      /\b(qq)\/([\w.]+)/i, // QQ
    ],
    replaced('name', /(.+)/, '$1Browser'),
    'version',
  ),
  rule(
    [/(oculus|sailfish|huawei|vivo|pico)browser\/([\w.]+)/i],
    replaced('name', /(.+)/, '$1 Browser'),
    'version',
  ),
  rule(
    [
      /samsungbrowser\/([\w.]+)/i, // Samsung Internet
    ],
    'version',
    fixed('name', 'Samsung Internet'),
  ),
  rule(
    [
      /metasr[/ ]?([\d.]+)/i, // Sogou Explorer
    ],
    'version',
    fixed('name', 'Sogou Explorer'),
  ),
  rule(
    [
      /(sogou)mo\w+\/([\d.]+)/i, // Sogou Mobile
    ],
    fixed('name', 'Sogou Mobile'),
    'version',
  ),
  rule(
    [
      /(electron)\/([\w.]+) safari/i, // Electron-based App
      /(tesla)(?: qtcarbrowser|\/(20\d\d\.[-\w.]+))/i, // Tesla
      /m?(qqbrowser|2345(?=browser|chrome|explorer))\w*[/ ]?v?([\w.]+)/i, // QQ/2345
    ],
    'name',
    'version',
  ),
  rule(
    [
      /(lbbrowser|rekonq)/i, // LieBao Browser/Rekonq
      /\[(linkedin)app\]/i, // LinkedIn App for iOS & Android
    ],
    'name',
  ),
  rule(
    [
      /ome\/([\w.]+) \w* ?(iron) saf/i, // Iron
      /ome\/([\w.]+).+qihu (360)[es]e/i, // 360
    ],
    'version',
    'name',
  ),
  rule(
    [
      /((?:fban\/fbios|fb_iab\/fb4a)(?!.+fbav)|;fbav\/([\w.]+);)/i, // Facebook App for iOS & Android
    ],
    fixed('name', 'Facebook'),
    'version',
  ),
  rule(
    [
      /(Klarna)\/([\w.]+)/i, // Klarna Shopping Browser for iOS & Android
      /(kakao(?:talk|story))[/ ]([\w.]+)/i, // Kakao App
      /(naver)\([^)]*?\b(\d+\.[\w.]+)/i, // Naver InApp
      /(daum)apps[/ ]([\w.]+)/i, // Daum App
      /safari (line)\/([\w.]+)/i, // Line App for iOS
      /\b(line)\/([\w.]+)\/iab/i, // Line App for Android
      /(alipay)client\/([\w.]+)/i, // Alipay
      /(twitter)(?:and| f.+e\/([\w.]+))/i, // Twitter
      /(chromium|instagram|snapchat)[/ ]([-\w.]+)/i, // Chromium/Instagram/Snapchat
    ],
    'name',
    'version',
  ),
  rule(
    [
      /\bgsa\/([\w.]+) .*safari\//i, // Google Search Appliance on iOS
    ],
    'version',
    fixed('name', 'GSA'),
  ),
  rule(
    [
      /musical_ly(?:.+app_?version\/|_)([\w.]+)/i, // TikTok
    ],
    'version',
    fixed('name', 'TikTok'),
  ),
  rule(
    [
      /headlesschrome(?:\/([\w.]+)| )/i, // Chrome Headless
    ],
    'version',
    fixed('name', 'Chrome Headless'),
  ),
  rule(
    [
      / wv\).+(chrome)\/([\w.]+)/i, // Chrome WebView
    ],
    fixed('name', 'Chrome WebView'),
    'version',
  ),
  rule(
    [
      /droid.+ version\/([\w.]+)\b.+(?:mobile safari|safari)/i, // Android Browser
    ],
    'version',
    fixed('name', 'Android Browser'),
  ),
  rule(
    [
      /(chrome|omniweb|arora|[tizenoka]{5} ?browser)\/v?([\w.]+)/i, // Chrome/OmniWeb/Arora/Tizen/Nokia
    ],
    'name',
    'version',
  ),
  rule(
    [
      /version\/([\w.,]+) .*mobile\/\w+ (safari)/i, // Mobile Safari
    ],
    'version',
    fixed('name', 'Mobile Safari'),
  ),
  rule(
    [
      /version\/([\w(.|,)]+) .*(mobile ?safari|safari)/i, // Safari & Safari Mobile
    ],
    'version',
    'name',
  ),
  rule(
    [
      /webkit.+?(mobile ?safari|safari)(\/[\w.]+)/i, // Safari < 3.0
    ],
    'name',
    lookedUp('version', OLD_SAFARI_VERSIONS),
  ),
  rule([/(webkit|khtml)\/([\w.]+)/i], 'name', 'version'),
  rule(
    [
      /(navigator|netscape\d?)\/([-\w.]+)/i, // Netscape
    ],
    fixed('name', 'Netscape'),
    'version',
  ),
  rule(
    [
      /(wolvic|librewolf)\/([\w.]+)/i, // Wolvic/LibreWolf
    ],
    'name',
    'version',
  ),
  rule(
    [
      /mobile vr; rv:([\w.]+)\).+firefox/i, // Firefox Reality
    ],
    'version',
    fixed('name', 'Firefox Reality'),
  ),
  rule(
    [
      /ekiohf.+(flow)\/([\w.]+)/i, // Flow
      /(swiftfox)/i, // Swiftfox
      /(icedragon|iceweasel|camino|chimera|fennec|maemo browser|minimo|conkeror)[/ ]?([\w.+]+)/i,
      /(seamonkey|k-meleon|icecat|iceape|firebird|phoenix|palemoon|basilisk|waterfox)\/([-\w.]+)$/i,
      /(firefox)\/([\w.]+)/i, // Other Firefox-based
      /(mozilla)\/([\w.]+) .+rv:.+gecko\/\d+/i, // Mozilla
      /(amaya|dillo|doris|icab|ladybird|lynx|mosaic|netsurf|obigo|polaris|w3m|(?:go|ice|up)[. ]?browser)[-/ ]?v?([\w.]+)/i,
      /\b(links) \(([\w.]+)/i, // Links
    ],
    'name',
    replaced('version', /_/g, '.'),
  ),
  rule(
    [
      /(cobalt)\/([\w.]+)/i, // Cobalt
    ],
    'name',
    replaced('version', /master.|lts./, ''),
  ),
];
