/*
 * The device rules for phone and tablet brands are ported from UAParser.js 1.0.42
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

import type { DeviceField } from './device';
import { lowerCase, type Rule, ruleKit } from './rules';

const { rule, fixed, derived, replaced, lookedUp } = ruleKit<DeviceField>();

/** Phones and tablets of the brands that name their models. */
export const BRAND_DEVICE_RULES: readonly Rule<DeviceField>[] = [
  rule(
    [/\b(sch-i[89]0\d|shw-m380s|sm-[ptx]\w{2,4}|gt-[pn]\d{2,4}|sgh-t8[56]9|nexus 10)/i],
    'model',
    fixed('vendor', 'Samsung'),
    fixed('type', 'tablet'),
  ),
  rule(
    [
      /\b((?:s[cgp]h|gt|sm)-(?![lr])\w+|sc[g-]?[\d]+a?|galaxy nexus)/i,
      /samsung[- ]((?!sm-[lr])[-\w]+)/i,
      /sec-(sgh\w+)/i,
    ],
    'model',
    fixed('vendor', 'Samsung'),
    fixed('type', 'mobile'),
  ),
  rule(
    [
      /(?:\/|\()(ip(?:hone|od)[\w, ]*)(?:\/|;)/i, // iPod/iPhone
    ],
    'model',
    fixed('vendor', 'Apple'),
    fixed('type', 'mobile'),
  ),
  rule(
    [
      /\((ipad);[-\w),; ]+apple/i, // iPad
      /applecoremedia\/[\w.]+ \((ipad)/i,
      /\b(ipad)\d\d?,\d\d?[;\]].+ios/i,
    ],
    'model',
    fixed('vendor', 'Apple'),
    fixed('type', 'tablet'),
  ),
  rule([/(macintosh);/i], 'model', fixed('vendor', 'Apple')),
  rule(
    [/\b(sh-?[altvz]?\d\d[a-ekm]?)/i],
    'model',
    fixed('vendor', 'Sharp'),
    fixed('type', 'mobile'),
  ),
  rule(
    [
      /\b((?:brt|eln|hey2?|gdi|jdn)-a?[lnw]09|(?:ag[rm]3?|jdn2|kob2)-a?[lw]0[09]hn)(?: bui|\)|;)/i,
    ],
    'model',
    fixed('vendor', 'Honor'),
    fixed('type', 'tablet'),
  ),
  rule(
    [/honor([-\w ]+)[;)]/i],
    'model',
    fixed('vendor', 'Honor'),
    fixed('type', 'mobile'),
  ),
  rule(
    [
      /\b((?:ag[rs][2356]?k?|bah[234]?|bg[2o]|bt[kv]|cmr|cpn|db[ry]2?|jdn2|got|kob2?k?|mon|pce|scm|sht?|[tw]gr|vrd)-[ad]?[lw][0125][09]b?|605hw|bg2-u03|(?:gem|fdr|m2|ple|t1)-[7a]0[1-4][lu]|t1-a2[13][lw]|mediapad[\w. ]*(?= bui|\)))\b(?!.+d\/s)/i,
    ],
    'model',
    fixed('vendor', 'Huawei'),
    fixed('type', 'tablet'),
  ),
  rule(
    [
      /(?:huawei)([-\w ]+)[;)]/i,
      /\b(nexus 6p|\w{2,4}e?-[atu]?[ln][\dx][012359c][adn]?)\b(?!.+d\/s)/i,
    ],
    'model',
    fixed('vendor', 'Huawei'),
    fixed('type', 'mobile'),
  ),
  rule(
    [
      /oid[^)]+; (2[\dbc]{4}(182|283|rp\w{2})[cgl]|m2105k81a?c)(?: bui|\))/i,
      /\b((?:red)?mi[-_ ]?pad[\w- ]*)(?: bui|\))/i, // Mi Pad tablets
    ],
    replaced('model', /_/g, ' '),
    fixed('vendor', 'Xiaomi'),
    fixed('type', 'tablet'),
  ),
  rule(
    [
      /\b(poco[\w ]+|m2\d{3}j\d\d[a-z]{2})(?: bui|\))/i, // Xiaomi POCO
      /\b; (\w+) build\/hm\1/i, // Xiaomi Hongmi 'numeric' models
      /\b(hm[-_ ]?note?[_ ]?(?:\d\w)?) bui/i, // Xiaomi Hongmi
      /\b(redmi[-_ ]?(?:note|k)?[\w_ ]+)(?: bui|\))/i, // Xiaomi Redmi
      /oid[^)]+; (m?[12][0-389][01]\w{3,6}[c-y])( bui|; wv|\))/i, // Xiaomi Redmi 'numeric' models
      /\b(mi[-_ ]?(?:a\d|one|one[_ ]plus|note lte|max|cc)?[_ ]?(?:\d?\w?)[_ ]?(?:plus|se|lite|pro)?)(?: bui|\))/i, // Xiaomi Mi
      / ([\w ]+) miui\/v?\d/i,
    ],
    replaced('model', /_/g, ' '),
    fixed('vendor', 'Xiaomi'),
    fixed('type', 'mobile'),
  ),
  rule(
    [
      /; (\w+) bui.+ oppo/i,
      /\b(cph[12]\d{3}|p(?:af|c[al]|d\w|e[ar])[mt]\d0|x9007|a101op)\b/i,
    ],
    'model',
    fixed('vendor', 'OPPO'),
    fixed('type', 'mobile'),
  ),
  rule(
    [/\b(opd2(\d{3}a?))(?: bui|\))/i],
    'model',
    lookedUp('vendor', {
      entries: [['OnePlus', ['304', '403', '203']]],
      otherwise: 'OPPO',
    }),
    fixed('type', 'tablet'),
  ),
  rule(
    [/vivo (\w+)(?: bui|\))/i, /\b(v[12]\d{3}\w?[at])(?: bui|;)/i],
    'model',
    fixed('vendor', 'Vivo'),
    fixed('type', 'mobile'),
  ),
  rule(
    [/\b(rmx[1-3]\d{3})(?: bui|;|\))/i],
    'model',
    fixed('vendor', 'Realme'),
    fixed('type', 'mobile'),
  ),
  rule(
    [
      /\b(milestone|droid(?:[2-4x]| (?:bionic|x2|pro|razr))?:?( 4g)?)\b[\w ]+build\//i,
      /\bmot(?:orola)?[- ](\w*)/i,
      /((?:moto(?! 360)[\w() ]+|xt\d{3,4}|nexus 6)(?= bui|\)))/i,
    ],
    'model',
    fixed('vendor', 'Motorola'),
    fixed('type', 'mobile'),
  ),
  rule(
    [/\b(mz60\d|xoom[2 ]{0,2}) build\//i],
    'model',
    fixed('vendor', 'Motorola'),
    fixed('type', 'tablet'),
  ),
  rule(
    [/((?=lg)?[vl]k-?\d{3}) bui| 3\.[-\w; ]{10}lg?-([06cv9]{3,4})/i],
    'model',
    fixed('vendor', 'LG'),
    fixed('type', 'tablet'),
  ),
  rule(
    [
      /(lm(?:-?f100[nv]?|-[\w.]+)(?= bui|\))|nexus [45])/i,
      /\blg[-e;/ ]+((?!browser|netcast|android tv|watch)\w+)/i,
      /\blg-?([\d\w]+) bui/i,
    ],
    'model',
    fixed('vendor', 'LG'),
    fixed('type', 'mobile'),
  ),
  rule(
    [
      /(ideatab[-\w ]+|602lv|d-42a|a101lv|a2109a|a3500-hv|s[56]000|pb-6505[my]|tb-?x?\d{3,4}(?:f[cu]|xu|[av])|yt\d?-[jx]?\d+[lfmx])( bui|;|\)|\/)/i,
      /lenovo ?(b[68]0[08]0-?[hf]?|tab(?:[\w- ]+?)|tb[\w-]{6,7})( bui|;|\)|\/)/i,
    ],
    'model',
    fixed('vendor', 'Lenovo'),
    fixed('type', 'tablet'),
  ),
  rule([/(nokia) (t[12][01])/i], 'vendor', 'model', fixed('type', 'tablet')),
  rule(
    [/(?:maemo|nokia).*(n900|lumia \d+|rm-\d+)/i, /nokia[-_ ]?(([-\w. ]*))/i],
    replaced('model', /_/g, ' '),
    fixed('type', 'mobile'),
    fixed('vendor', 'Nokia'),
  ),
  rule(
    [
      /(pixel (c|tablet))\b/i, // Google Pixel C/Tablet
    ],
    'model',
    fixed('vendor', 'Google'),
    fixed('type', 'tablet'),
  ),
  rule(
    [
      /droid.+; (pixel[\daxl ]{0,6})(?: bui|\))/i, // Google Pixel
    ],
    'model',
    fixed('vendor', 'Google'),
    fixed('type', 'mobile'),
  ),
  rule(
    [
      /droid.+; (a?\d[0-2]{2}so|[c-g]\d{4}|so[-gl]\w+|xq-a\w[4-7][12])(?= bui|\).+chrome\/(?![1-6]{0,1}\d\.))/i,
    ],
    'model',
    fixed('vendor', 'Sony'),
    fixed('type', 'mobile'),
  ),
  rule(
    [/sony tablet [ps]/i, /\b(?:sony)?sgp\w+(?: bui|\))/i],
    fixed('model', 'Xperia Tablet'),
    fixed('vendor', 'Sony'),
    fixed('type', 'tablet'),
  ),
  rule(
    [/ (kb2005|in20[12]5|be20[12][59])\b/i, /(?:one)?(?:plus)? (a\d0\d\d)(?: b|\))/i],
    'model',
    fixed('vendor', 'OnePlus'),
    fixed('type', 'mobile'),
  ),
  rule(
    [
      /(alexa)webm/i,
      /(kf[a-z]{2}wi|aeo(?!bc)\w\w)( bui|\))/i, // Kindle Fire without Silk / Echo Show
      /(kf[a-z]+)( bui|\)).+silk\//i, // Kindle Fire HD
    ],
    'model',
    fixed('vendor', 'Amazon'),
    fixed('type', 'tablet'),
  ),
  rule(
    [
      /((?:sd|kf)[0349hijorstuw]+)( bui|\)).+silk\//i, // Fire Phone
    ],
    replaced('model', /(.+)/g, 'Fire Phone $1'),
    fixed('vendor', 'Amazon'),
    fixed('type', 'mobile'),
  ),
  rule(
    [
      /(playbook);[-\w),; ]+(rim)/i, // BlackBerry PlayBook
    ],
    'model',
    'vendor',
    fixed('type', 'tablet'),
  ),
  rule(
    [
      /\b((?:bb[a-f]|st[hv])100-\d)/i,
      /\(bb10; (\w+)/i, // BlackBerry 10
    ],
    'model',
    fixed('vendor', 'BlackBerry'),
    fixed('type', 'mobile'),
  ),
  rule(
    [/(?:\b|asus_)(transfo[prime ]{4,10} \w+|eeepc|slider \w+|nexus 7|padfone|p00[cj])/i],
    'model',
    fixed('vendor', 'ASUS'),
    fixed('type', 'tablet'),
  ),
  rule(
    [/ (z[bes]6[027][012][km][ls]|zenfone \d\w?)\b/i],
    'model',
    fixed('vendor', 'ASUS'),
    fixed('type', 'mobile'),
  ),
  rule(
    [
      /(nexus 9)/i, // HTC Nexus 9
    ],
    'model',
    fixed('vendor', 'HTC'),
    fixed('type', 'tablet'),
  ),
  rule(
    [
      /(htc)[-;_ ]{1,2}([\w ]+(?=\)| bui)|\w+)/i, // HTC
      /(zte)[- ]([\w ]+?)(?: bui|\/|\))/i,
      /(alcatel|geeksphone|nexian|panasonic(?!(?:;|\.))|sony(?!-bra))[-_ ]?([-\w]*)/i, // Alcatel/GeeksPhone/Nexian/Panasonic/Sony
    ],
    'vendor',
    replaced('model', /_/g, ' '),
    fixed('type', 'mobile'),
  ),
  rule(
    [
      /droid [\w.]+; ((?:8[14]9[16]|9(?:0(?:48|60|8[01])|1(?:3[27]|66)|2(?:6[69]|9[56])|466))[gqswx])\w*(\)| bui)/i,
    ],
    'model',
    fixed('vendor', 'TCL'),
    fixed('type', 'tablet'),
  ),
  rule(
    [/(itel) ((\w+))/i],
    derived('vendor', lowerCase),
    'model',
    lookedUp('type', {
      entries: [['tablet', ['p10001l', 'w7001']]],
      otherwise: 'mobile',
    }),
  ),
  rule(
    [/droid.+; ([ab][1-7]-?[0178a]\d\d?)/i],
    'model',
    fixed('vendor', 'Acer'),
    fixed('type', 'tablet'),
  ),
  rule(
    [/droid.+; (m[1-5] note) bui/i, /\bmz-([-\w]{2,})/i],
    'model',
    fixed('vendor', 'Meizu'),
    fixed('type', 'mobile'),
  ),
  rule(
    [/; ((?:power )?armor(?:[\w ]{0,8}))(?: bui|\))/i],
    'model',
    fixed('vendor', 'Ulefone'),
    fixed('type', 'mobile'),
  ),
  rule(
    [/; (energy ?\w+)(?: bui|\))/i, /; energizer ([\w ]+)(?: bui|\))/i],
    'model',
    fixed('vendor', 'Energizer'),
    fixed('type', 'mobile'),
  ),
  rule(
    [/; cat (b35);/i, /; (b15q?|s22 flip|s48c|s62 pro)(?: bui|\))/i],
    'model',
    fixed('vendor', 'Cat'),
    fixed('type', 'mobile'),
  ),
  rule(
    [/((?:new )?andromax[\w- ]+)(?: bui|\))/i],
    'model',
    fixed('vendor', 'Smartfren'),
    fixed('type', 'mobile'),
  ),
  rule(
    [/droid.+; (a(?:015|06[35]|142p?))/i],
    'model',
    fixed('vendor', 'Nothing'),
    fixed('type', 'mobile'),
  ),
  rule(
    [
      /; (x67 5g|tikeasy \w+|ac[1789]\d\w+)( b|\))/i,
      /archos ?(5|gamepad2?|([\w ]*[t1789]|hello) ?\d[\w ]*)( b|\))/i,
    ],
    'model',
    fixed('vendor', 'Archos'),
    fixed('type', 'tablet'),
  ),
  rule(
    [/archos ([\w ]+)( b|\))/i, /; (ac[3-6]\d\w{2,8})( b|\))/i],
    'model',
    fixed('vendor', 'Archos'),
    fixed('type', 'mobile'),
  ),
  rule(
    [
      /(imo) (tab \w+)/i, // IMO
      /(infinix) (x1101b?)/i, // Infinix XPad
    ],
    'vendor',
    'model',
    fixed('type', 'tablet'),
  ),
];
