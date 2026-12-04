/**
 * Shared IANA time-zone schema and canonicalizer — browser- and server-safe.
 *
 * Separating the wire/storage form check (`IanaTimeZoneSchema`) from the
 * runtime `Intl` existence/canonicalization check (`canonicalizeIanaTimeZone`)
 * keeps contracts and offline clients independent of local tzdata versions
 * while giving servers one canonical validator.
 */
import { z } from 'zod';

/** Default IANA time zone used when an application has no specific zone configured. */
export const DEFAULT_TIME_ZONE = 'UTC' as const;

const IANA_TIME_ZONE_PATTERN = /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+){0,2}$/;

/**
 * Form-only Zod schema for an IANA time-zone identifier (up to 64 characters,
 * 1 to 3 slash-separated segments starting with an ASCII letter). Deliberately
 * avoids calling `Intl` so clients with older tzdata never reject stored or
 * served zones.
 */
export const IanaTimeZoneSchema = z
  .string()
  .min(1, 'expected an IANA time zone')
  .max(64, 'IANA time zone must be at most 64 characters')
  .regex(IANA_TIME_ZONE_PATTERN, 'expected an IANA time zone');

/** Syntactically valid IANA time-zone identifier. */
export type IanaTimeZone = z.infer<typeof IanaTimeZoneSchema>;

/**
 * Validate that `value` matches {@link IanaTimeZoneSchema} (without trimming)
 * and resolves against the current runtime's `Intl` time-zone database,
 * returning its canonical IANA spelling (for example `'asia/kuala_lumpur'` →
 * `'Asia/Kuala_Lumpur'`) or `null` when invalid or unknown.
 *
 * Rejects bare UTC offsets such as `'+08:00'` even though `Intl.DateTimeFormat`
 * accepts them.
 */
export function canonicalizeIanaTimeZone(value: string): IanaTimeZone | null {
  if (!IanaTimeZoneSchema.safeParse(value).success) return null;
  try {
    const resolved = new Intl.DateTimeFormat('en-US', {
      timeZone: value,
    }).resolvedOptions().timeZone;
    return IanaTimeZoneSchema.safeParse(resolved).success ? resolved : null;
  } catch {
    return null;
  }
}
