import { z } from 'zod';

/** ISO 3166-1 alpha-2 country code (two uppercase ASCII letters, such as `'AM'` or `'DE'`). */
const ISO2_COUNTRY_CODE_RE = /^[A-Z]{2}$/;
const REGIONAL_INDICATOR_A = 0x1f1e6;
const ASCII_UPPER_A = 65;

/** How an offline machine country answer was determined. */
export const MachineCountrySourceSchema = z.enum(['ip-database', 'time-zone']);
/** How an offline machine country answer was determined. */
export type MachineCountrySource = z.infer<typeof MachineCountrySourceSchema>;

/**
 * Result of offline machine country detection: either a verified ISO 3166-1 alpha-2 country code
 * paired with its source, or `{ country: null, source: null }` when no reliable signal exists.
 */
export const MachineCountrySchema = z
  .union([
    z
      .strictObject({
        country: z.string().regex(ISO2_COUNTRY_CODE_RE),
        source: MachineCountrySourceSchema,
      })
      .readonly(),
    z
      .strictObject({
        country: z.null(),
        source: z.null(),
      })
      .readonly(),
  ])
  .readonly();
/** Result of offline machine country detection. */
export type MachineCountry = z.infer<typeof MachineCountrySchema>;

/** Normalize an ISO 3166-1 alpha-2 country code to two uppercase ASCII letters, or `null`. */
export function normalizeCountryCode(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const code = value.trim().toUpperCase();
  return ISO2_COUNTRY_CODE_RE.test(code) ? code : null;
}

/** Format a compact display label from a machine identifier (`'m5'` → `'M5'`, `' dev '` → `'DEV'`). */
export function machineShortName(id: string): string {
  return id.trim().toUpperCase();
}

/** Convert an ISO 3166-1 alpha-2 country code (`'AM'`, `'de'`) to its Unicode flag emoji, or `null`. */
export function countryCodeToFlag(code: string | null | undefined): string | null {
  const normalized = normalizeCountryCode(code);
  if (normalized === null) return null;
  const first = REGIONAL_INDICATOR_A + (normalized.charCodeAt(0) - ASCII_UPPER_A);
  const second = REGIONAL_INDICATOR_A + (normalized.charCodeAt(1) - ASCII_UPPER_A);
  return String.fromCodePoint(first, second);
}
