import { BRAND_DEVICE_RULES } from './device-brands';
import { MIXED_DEVICE_RULES } from './device-mixed';
import { OTHER_DEVICE_RULES } from './device-others';
import { matchRules } from './rules';
import type { UserAgentDescription, UserAgentDeviceType } from './schema';

export type DeviceField = 'vendor' | 'model' | 'type';

const DEVICE_RULES = [
  ...BRAND_DEVICE_RULES,
  ...MIXED_DEVICE_RULES,
  ...OTHER_DEVICE_RULES,
];

/** Headsets and Glass the rules file as wearables, and the VR mode of a phone browser. */
const HEADSET = /\b(?:quest|pico|glass)\b/i;
const MOBILE_VR = /\bmobile vr\b/i;

function typeOf(
  found: string | undefined,
  userAgent: string,
): UserAgentDeviceType | null {
  if (found === 'wearable' && HEADSET.test(userAgent)) return 'xr';
  if (found === undefined) return MOBILE_VR.test(userAgent) ? 'xr' : null;
  // Narrowed by value rather than by the schema, so describing loads no `zod`.
  switch (found) {
    case 'mobile':
    case 'tablet':
    case 'console':
    case 'smarttv':
    case 'wearable':
    case 'embedded':
      return found;
    default:
      throw new Error(`A device rule names the undeclared form factor "${found}"`);
  }
}

export function describeDevice(userAgent: string): UserAgentDescription['device'] {
  const found = matchRules(userAgent, DEVICE_RULES);
  return {
    type: typeOf(found.type, userAgent),
    vendor: found.vendor ?? null,
    model: found.model ?? null,
  };
}
