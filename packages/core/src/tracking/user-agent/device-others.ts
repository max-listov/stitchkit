/*
 * The device rules for TVs, consoles, wearables, headsets and embedded devices are ported from UAParser.js 1.0.42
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
import { type Rule, ruleKit, withoutLeadingSpace } from './rules';

const { rule, fixed, derived, replaced } = ruleKit<DeviceField>();

/** Smart TVs, consoles, wearables, headsets, embedded devices, then generic form factors. */
export const OTHER_DEVICE_RULES: readonly Rule<DeviceField>[] = [
  rule(
    [
      /smart-tv.+(samsung)/i, // Samsung
    ],
    'vendor',
    fixed('type', 'smarttv'),
  ),
  rule(
    [/hbbtv.+maple;(\d+)/i],
    replaced('model', /^/, 'SmartTV'),
    fixed('vendor', 'Samsung'),
    fixed('type', 'smarttv'),
  ),
  rule(
    [
      /(nux; netcast.+smarttv|lg (netcast\.tv-201\d|android tv))/i, // LG SmartTV
    ],
    fixed('vendor', 'LG'),
    fixed('type', 'smarttv'),
  ),
  rule(
    [
      /(apple) ?tv/i, // Apple TV
    ],
    'vendor',
    fixed('model', 'Apple TV'),
    fixed('type', 'smarttv'),
  ),
  rule(
    [
      /crkey/i, // Google Chromecast
    ],
    fixed('model', 'Chromecast'),
    fixed('vendor', 'Google'),
    fixed('type', 'smarttv'),
  ),
  rule(
    [
      /droid.+aft(\w+)( bui|\))/i, // Fire TV
    ],
    'model',
    fixed('vendor', 'Amazon'),
    fixed('type', 'smarttv'),
  ),
  rule(
    [
      /(shield \w+ tv)/i, // Nvidia Shield TV
    ],
    'model',
    fixed('vendor', 'Nvidia'),
    fixed('type', 'smarttv'),
  ),
  rule(
    [
      /\(dtv[);].+(aquos)/i,
      /(aquos-tv[\w ]+)\)/i, // Sharp
    ],
    'model',
    fixed('vendor', 'Sharp'),
    fixed('type', 'smarttv'),
  ),
  rule(
    [
      /(bravia[\w ]+)( bui|\))/i, // Sony
    ],
    'model',
    fixed('vendor', 'Sony'),
    fixed('type', 'smarttv'),
  ),
  rule(
    [
      /(mi(tv|box)-?\w+) bui/i, // Xiaomi
    ],
    'model',
    fixed('vendor', 'Xiaomi'),
    fixed('type', 'smarttv'),
  ),
  rule(
    [
      /Hbbtv.*(technisat) (.*);/i, // TechniSAT
    ],
    'vendor',
    'model',
    fixed('type', 'smarttv'),
  ),
  rule(
    [
      /\b(roku)[\dx]*[)/]((?:dvp-)?[\d.]*)/i, // Roku
      /hbbtv\/\d+\.\d+\.\d+ +\([\w+ ]*; *([\w\d][^;]*);([^;]*)/i, // HbbTV devices
    ],
    derived('vendor', withoutLeadingSpace),
    derived('model', withoutLeadingSpace),
    fixed('type', 'smarttv'),
  ),
  rule(
    [/droid.+; ([\w- ]+) (?:android tv|smart[- ]?tv)/i],
    'model',
    fixed('type', 'smarttv'),
  ),
  rule([/\b(android tv|smart[- ]?tv|opera tv|tv; rv:)\b/i], fixed('type', 'smarttv')),
  rule(
    [
      /(ouya)/i, // Ouya
      /(nintendo) ([wids3utch]+)/i, // Nintendo
    ],
    'vendor',
    'model',
    fixed('type', 'console'),
  ),
  rule(
    [
      /droid.+; (shield)( bui|\))/i, // Nvidia Portable
    ],
    'model',
    fixed('vendor', 'Nvidia'),
    fixed('type', 'console'),
  ),
  rule(
    [
      /(playstation \w+)/i, // Playstation
    ],
    'model',
    fixed('vendor', 'Sony'),
    fixed('type', 'console'),
  ),
  rule(
    [
      /\b(xbox(?: one)?(?!; xbox))[); ]/i, // Microsoft Xbox
    ],
    'model',
    fixed('vendor', 'Microsoft'),
    fixed('type', 'console'),
  ),
  rule(
    [
      /\b(sm-[lr]\d\d[0156][fnuw]?s?|gear live)\b/i, // Samsung Galaxy Watch
    ],
    'model',
    fixed('vendor', 'Samsung'),
    fixed('type', 'wearable'),
  ),
  rule(
    [
      /((pebble))app/i, // Pebble
      /(asus|google|lg|oppo) ((pixel |zen)?watch[\w ]*)( bui|\))/i, // Asus ZenWatch / LG Watch / Pixel Watch
    ],
    'vendor',
    'model',
    fixed('type', 'wearable'),
  ),
  rule(
    [
      /(ow(?:19|20)?we?[1-3]{1,3})/i, // Oppo Watch
    ],
    'model',
    fixed('vendor', 'OPPO'),
    fixed('type', 'wearable'),
  ),
  rule(
    [
      /(watch)(?: ?os[,/]|\d,\d\/)[\d.]+/i, // Apple Watch
    ],
    'model',
    fixed('vendor', 'Apple'),
    fixed('type', 'wearable'),
  ),
  rule(
    [
      /(opwwe\d{3})/i, // OnePlus Watch
    ],
    'model',
    fixed('vendor', 'OnePlus'),
    fixed('type', 'wearable'),
  ),
  rule(
    [
      /(moto 360)/i, // Motorola 360
    ],
    'model',
    fixed('vendor', 'Motorola'),
    fixed('type', 'wearable'),
  ),
  rule(
    [
      /(smartwatch 3)/i, // Sony SmartWatch
    ],
    'model',
    fixed('vendor', 'Sony'),
    fixed('type', 'wearable'),
  ),
  rule(
    [
      /(g watch r)/i, // LG G Watch R
    ],
    'model',
    fixed('vendor', 'LG'),
    fixed('type', 'wearable'),
  ),
  rule(
    [/droid.+; (wt63?0{2,3})\)/i],
    'model',
    fixed('vendor', 'Zebra'),
    fixed('type', 'wearable'),
  ),
  rule(
    [
      /droid.+; (glass) \d/i, // Google Glass
    ],
    'model',
    fixed('vendor', 'Google'),
    fixed('type', 'wearable'),
  ),
  rule(
    [
      /(pico) (4|neo3(?: link|pro)?)/i, // Pico
    ],
    'vendor',
    'model',
    fixed('type', 'wearable'),
  ),
  rule(
    [
      /; (quest( \d| pro)?)/i, // Oculus Quest
    ],
    'model',
    fixed('vendor', 'Facebook'),
    fixed('type', 'wearable'),
  ),
  rule(
    [
      /(tesla)(?: qtcarbrowser|\/[-\w.]+)/i, // Tesla
    ],
    'vendor',
    fixed('type', 'embedded'),
  ),
  rule(
    [
      /(aeobc)\b/i, // Echo Dot
    ],
    'model',
    fixed('vendor', 'Amazon'),
    fixed('type', 'embedded'),
  ),
  rule(
    [
      /(homepod).+mac os/i, // Apple HomePod
    ],
    'model',
    fixed('vendor', 'Apple'),
    fixed('type', 'embedded'),
  ),
  rule([/windows iot/i], fixed('type', 'embedded')),
  rule(
    [
      /droid .+?; ([^;]+?)(?: bui|; wv\)|\) applew).+? mobile safari/i, // Android Phones from Unidentified Vendors
    ],
    'model',
    fixed('type', 'mobile'),
  ),
  rule(
    [
      /droid .+?; ([^;]+?)(?: bui|\) applew).+?(?! mobile) safari/i, // Android Tablets from Unidentified Vendors
    ],
    'model',
    fixed('type', 'tablet'),
  ),
  rule(
    [
      /\b((tablet|tab)[;/]|focus\/\d(?!.+mobile))/i, // Unidentifiable Tablet
    ],
    fixed('type', 'tablet'),
  ),
  rule(
    [
      /(phone|mobile(?:[;/]| [ \w/.]*safari)|pda(?=.+windows ce))/i, // Unidentifiable Mobile
    ],
    fixed('type', 'mobile'),
  ),
  rule(
    [
      /droid .+?; ([\w. -]+)( bui|\))/i, // Generic Android Device
    ],
    'model',
    fixed('vendor', 'Generic'),
  ),
];
