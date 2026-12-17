/*
 * The OS rules are ported from UAParser.js 1.0.42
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

export type OsField = 'name' | 'version';

const { rule, fixed, replaced, lookedUp } = ruleKit<OsField>();

/** Windows names its releases by NT version. */
const WINDOWS_VERSIONS: LookupTable = {
  entries: [
    ['7', ['NT 6.1']],
    ['8', ['NT 6.2']],
    ['10', ['NT 6.4', 'NT 10.0']],
    ['2000', ['NT 5.0']],
    ['ME', ['4.90']],
    ['NT 3.11', ['NT3.51']],
    ['NT 4.0', ['NT4.0']],
    ['XP', ['NT 5.1', 'NT 5.2']],
    ['Vista', ['NT 6.0']],
    ['8.1', ['NT 6.3']],
    ['RT', ['ARM']],
  ],
};

export const OS_RULES: readonly Rule<OsField>[] = [
  rule(
    [
      /microsoft (windows) (vista|xp)/i, // Windows (iTunes)
    ],
    'name',
    'version',
  ),
  rule(
    [
      /(windows (?:phone(?: os)?|mobile|iot))[/ ]?([\d.\w ]*)/i, // Windows Phone
    ],
    'name',
    lookedUp('version', WINDOWS_VERSIONS),
  ),
  rule(
    [
      /windows nt 6\.2; (arm)/i, // Windows RT
      /windows[/ ]([ntce\d. ]+\w)(?!.+xbox)/i,
      /(?:win(?=3|9|n)|win 9x )([nt\d.]+)/i,
    ],
    lookedUp('version', WINDOWS_VERSIONS),
    fixed('name', 'Windows'),
  ),
  rule(
    [
      /[adehimnop]{4,7}\b(?:.*os ([\w]+) like mac|; opera)/i, // iOS
      /(?:ios;fbsv\/|iphone.+ios[/ ])([\d.]+)/i,
      /cfnetwork\/.+darwin/i,
    ],
    replaced('version', /_/g, '.'),
    fixed('name', 'iOS'),
  ),
  rule(
    [
      /(mac os x) ?([\w. ]*)/i,
      /(macintosh|mac_powerpc\b)(?!.+haiku)/i, // Mac OS
    ],
    fixed('name', 'macOS'),
    replaced('version', /_/g, '.'),
  ),
  rule(
    [
      /droid ([\w.]+)\b.+(android[- ]x86|harmonyos)/i, // Android-x86/HarmonyOS
    ],
    'version',
    'name',
  ),
  rule(
    [
      /(ubuntu) ([\w.]+) like android/i, // Ubuntu Touch
    ],
    replaced('name', /(.+)/, '$1 Touch'),
    'version',
  ),
  rule(
    [
      /(android|bada|blackberry|kaios|maemo|meego|openharmony|qnx|rim tablet os|sailfish|series40|symbian|tizen|webos)\w*[-/; ]?([\d.]*)/i,
    ],
    'name',
    'version',
  ),
  rule(
    [
      /\(bb(10);/i, // BlackBerry 10
    ],
    'version',
    fixed('name', 'BlackBerry'),
  ),
  rule(
    [
      /(?:symbian ?os|symbos|s60(?=;)|series ?60)[-/ ]?([\w.]*)/i, // Symbian
    ],
    'version',
    fixed('name', 'Symbian'),
  ),
  rule(
    [
      /mozilla\/[\d.]+ \((?:mobile|tablet|tv|mobile; [\w ]+); rv:.+ gecko\/([\w.]+)/i, // Firefox OS
    ],
    'version',
    fixed('name', 'Firefox OS'),
  ),
  rule(
    [
      /web0s;.+rt(tv)/i,
      /\b(?:hp)?wos(?:browser)?\/([\w.]+)/i, // WebOS
    ],
    'version',
    fixed('name', 'webOS'),
  ),
  rule(
    [
      /watch(?: ?os[,/]|\d,\d\/)([\d.]+)/i, // watchOS
    ],
    'version',
    fixed('name', 'watchOS'),
  ),
  rule(
    [
      /crkey\/([\d.]+)/i, // Google Chromecast
    ],
    'version',
    fixed('name', 'Chromecast'),
  ),
  rule(
    [
      /(cros) [\w]+(?:\)| ([\w.]+)\b)/i, // Chromium OS
    ],
    fixed('name', 'Chrome OS'),
    'version',
  ),
  rule(
    [
      /panasonic;(viera)/i, // Panasonic Viera
      /(netrange)mmh/i, // Netrange
      /(nettv)\/(\d+\.[\w.]+)/i, // NetTV
      /(nintendo|playstation) ([wids345portablevuch]+)/i, // Nintendo/Playstation
      /(xbox); +xbox ([^);]+)/i, // Microsoft Xbox (360, One, X, S, Series X, Series S)
      /\b(joli|palm)\b ?(?:os)?\/?([\w.]*)/i, // Joli/Palm
      /(mint)[/() ]?(\w*)/i, // Mint
      /(mageia|vectorlinux)[; ]/i, // Mageia/VectorLinux
      /([kxln]?ubuntu|debian|suse|opensuse|gentoo|arch(?= linux)|slackware|fedora|mandriva|centos|pclinuxos|red ?hat|zenwalk|linpus|raspbian|plan 9|minix|risc os|contiki|deepin|manjaro|elementary os|sabayon|linspire)(?: gnu\/linux)?(?: enterprise)?(?:[- ]linux)?(?:-gnu)?[-/ ]?(?!chrom|package)([-\w.]*)/i,
      /(hurd|linux)(?: arm\w*| x86\w*| ?)([\w.]*)/i, // Hurd/Linux
      /(gnu) ?([\w.]*)/i, // GNU
      /\b([-frentopcghs]{0,5}bsd|dragonfly)[/ ]?(?!amd|[ix346]{1,2}86)([\w.]*)/i, // FreeBSD/NetBSD/OpenBSD/PC-BSD/GhostBSD/DragonFly
      /(haiku) (\w+)/i, // Haiku
    ],
    'name',
    'version',
  ),
  rule(
    [
      /(sunos) ?([\w.\d]*)/i, // Solaris
    ],
    fixed('name', 'Solaris'),
    'version',
  ),
  rule(
    [
      /((?:open)?solaris)[-/ ]?([\w.]*)/i, // Solaris
      /(aix) ((\d)(?=\.|\)| )[\w.])*/i, // AIX
      /\b(beos|os\/2|amigaos|morphos|openvms|fuchsia|hp-ux|serenityos)/i, // BeOS/OS2/AmigaOS/MorphOS/OpenVMS/Fuchsia/HP-UX/SerenityOS
      /(unix) ?([\w.]*)/i, // UNIX
    ],
    'name',
    'version',
  ),
];
