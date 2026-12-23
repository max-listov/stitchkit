/*
 * The device rules for mixed vendors are ported from UAParser.js 1.0.42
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
import { type Rule, ruleKit } from './rules';

const { rule, fixed, replaced } = ruleKit<DeviceField>();

/** Phones and tablets of mixed and smaller vendors, after the brands. */
export const MIXED_DEVICE_RULES: readonly Rule<DeviceField>[] = [
  rule(
    [
      /(blackberry|benq|palm(?=-)|sonyericsson|acer|asus(?! zenw)|dell|jolla|meizu|motorola|polytron|infinix|tecno|micromax|advan)[-_ ]?([-\w]*)/i,
      /; (hmd|imo) ([\w ]+?)(?: bui|\))/i, // HMD/IMO
      /(hp) ([\w ]+\w)/i, // HP iPAQ
      /(microsoft); (lumia[\w ]+)/i, // Microsoft Lumia
      /(lenovo)[-_ ]?([-\w ]+?)(?: bui|\)|\/)/i, // Lenovo
      /(oppo) ?([\w ]+) bui/i, // OPPO
    ],
    'vendor',
    'model',
    fixed('type', 'mobile'),
  ),
  rule(
    [
      /(kobo)\s(ereader|touch)/i, // Kobo
      /(hp).+(touchpad(?!.+tablet)|tablet)/i, // HP TouchPad
      /(kindle)\/([\w.]+)/i, // Kindle
      /(nook)[\w ]+build\/(\w+)/i, // Nook
      /(dell) (strea[kpr\d ]*[\dko])/i, // Dell Streak
      /(le[- ]+pan)[- ]+(\w{1,9}) bui/i, // Le Pan Tablets
      /(trinity)[- ]*(t\d{3}) bui/i, // Trinity Tablets
      /(gigaset)[- ]+(q\w{1,9}) bui/i, // Gigaset Tablets
      /(vodafone) ([\w ]+)(?:\)| bui)/i, // Vodafone
    ],
    'vendor',
    'model',
    fixed('type', 'tablet'),
  ),
  rule(
    [
      /(surface duo)/i, // Surface Duo
    ],
    'model',
    fixed('vendor', 'Microsoft'),
    fixed('type', 'tablet'),
  ),
  rule(
    [
      /droid [\d.]+; (fp\du?)(?: b|\))/i, // Fairphone
    ],
    'model',
    fixed('vendor', 'Fairphone'),
    fixed('type', 'mobile'),
  ),
  rule(
    [
      /(u304aa)/i, // AT&T
    ],
    'model',
    fixed('vendor', 'AT&T'),
    fixed('type', 'mobile'),
  ),
  rule(
    [
      /\bsie-(\w*)/i, // Siemens
    ],
    'model',
    fixed('vendor', 'Siemens'),
    fixed('type', 'mobile'),
  ),
  rule(
    [
      /\b(rct\w+) b/i, // RCA Tablets
    ],
    'model',
    fixed('vendor', 'RCA'),
    fixed('type', 'tablet'),
  ),
  rule(
    [
      /\b(venue[\d ]{2,7}) b/i, // Dell Venue Tablets
    ],
    'model',
    fixed('vendor', 'Dell'),
    fixed('type', 'tablet'),
  ),
  rule(
    [
      /\b(q(?:mv|ta)\w+) b/i, // Verizon Tablet
    ],
    'model',
    fixed('vendor', 'Verizon'),
    fixed('type', 'tablet'),
  ),
  rule(
    [
      /\b(?:barnes[& ]+noble |bn[rt])([\w+ ]*) b/i, // Barnes & Noble Tablet
    ],
    'model',
    fixed('vendor', 'Barnes & Noble'),
    fixed('type', 'tablet'),
  ),
  rule(
    [/\b(tm\d{3}\w+) b/i],
    'model',
    fixed('vendor', 'NuVision'),
    fixed('type', 'tablet'),
  ),
  rule(
    [
      /\b(k88) b/i, // ZTE K Series Tablet
    ],
    'model',
    fixed('vendor', 'ZTE'),
    fixed('type', 'tablet'),
  ),
  rule(
    [
      /\b(nx\d{3}j) b/i, // ZTE Nubia
    ],
    'model',
    fixed('vendor', 'ZTE'),
    fixed('type', 'mobile'),
  ),
  rule(
    [
      /\b(gen\d{3}) b.+49h/i, // Swiss GEN Mobile
    ],
    'model',
    fixed('vendor', 'Swiss'),
    fixed('type', 'mobile'),
  ),
  rule(
    [
      /\b(zur\d{3}) b/i, // Swiss ZUR Tablet
    ],
    'model',
    fixed('vendor', 'Swiss'),
    fixed('type', 'tablet'),
  ),
  rule(
    [
      /\b((zeki)?tb.*\b) b/i, // Zeki Tablets
    ],
    'model',
    fixed('vendor', 'Zeki'),
    fixed('type', 'tablet'),
  ),
  rule(
    [
      /\b([yr]\d{2}) b/i,
      /\b(dragon[- ]+touch |dt)(\w{5}) b/i, // Dragon Touch Tablet
    ],
    fixed('vendor', 'Dragon Touch'),
    'model',
    fixed('type', 'tablet'),
  ),
  rule(
    [
      /\b(ns-?\w{0,9}) b/i, // Insignia Tablets
    ],
    'model',
    fixed('vendor', 'Insignia'),
    fixed('type', 'tablet'),
  ),
  rule(
    [
      /\b((nxa|next)-?\w{0,9}) b/i, // NextBook Tablets
    ],
    'model',
    fixed('vendor', 'NextBook'),
    fixed('type', 'tablet'),
  ),
  rule(
    [
      /\b(xtreme_)?(v(1[045]|2[015]|[3469]0|7[05])) b/i, // Voice Xtreme Phones
    ],
    fixed('vendor', 'Voice'),
    'model',
    fixed('type', 'mobile'),
  ),
  rule(
    [
      /\b(lvtel-)?(v1[12]) b/i, // LvTel Phones
    ],
    fixed('vendor', 'LvTel'),
    'model',
    fixed('type', 'mobile'),
  ),
  rule(
    [
      /\b(ph-1) /i, // Essential PH-1
    ],
    'model',
    fixed('vendor', 'Essential'),
    fixed('type', 'mobile'),
  ),
  rule(
    [
      /\b(v(100md|700na|7011|917g).*\b) b/i, // Envizen Tablets
    ],
    'model',
    fixed('vendor', 'Envizen'),
    fixed('type', 'tablet'),
  ),
  rule(
    [
      /\b(trio[-\w. ]+) b/i, // MachSpeed Tablets
    ],
    'model',
    fixed('vendor', 'MachSpeed'),
    fixed('type', 'tablet'),
  ),
  rule(
    [
      /\btu_(1491) b/i, // Rotor Tablets
    ],
    'model',
    fixed('vendor', 'Rotor'),
    fixed('type', 'tablet'),
  ),
  rule(
    [
      /((?:tegranote|shield t(?!.+d tv))[\w- ]*?)(?: b|\))/i, // Nvidia Tablets
    ],
    'model',
    fixed('vendor', 'Nvidia'),
    fixed('type', 'tablet'),
  ),
  rule(
    [
      /(sprint) (\w+)/i, // Sprint Phones
    ],
    'vendor',
    'model',
    fixed('type', 'mobile'),
  ),
  rule(
    [
      /(kin\.[onetw]{3})/i, // Microsoft Kin
    ],
    replaced('model', /\./g, ' '),
    fixed('vendor', 'Microsoft'),
    fixed('type', 'mobile'),
  ),
  rule(
    [
      /droid.+; (cc6666?|et5[16]|mc[239][23]x?|vc8[03]x?)\)/i, // Zebra
    ],
    'model',
    fixed('vendor', 'Zebra'),
    fixed('type', 'tablet'),
  ),
  rule(
    [/droid.+; (ec30|ps20|tc[2-8]\d[kx])\)/i],
    'model',
    fixed('vendor', 'Zebra'),
    fixed('type', 'mobile'),
  ),
];
