import { z } from 'zod';

/**
 * The form factor a device rule names. A user agent that names none has no
 * type (`null`): a desktop browser and an unknown client look alike here.
 */
export const UserAgentDeviceTypeSchema = z.enum([
  'mobile',
  'tablet',
  'console',
  'smarttv',
  'wearable',
  'xr',
  'embedded',
]);
export type UserAgentDeviceType = z.infer<typeof UserAgentDeviceTypeSchema>;

/**
 * A described User-Agent; `null` is a value the string does not carry. A major
 * is the version up to its first dot. `bot` is what `isBotUserAgent` decides.
 */
export const UserAgentDescriptionSchema = z.object({
  browser: z.object({
    name: z.string().nullable(),
    version: z.string().nullable(),
    major: z.string().nullable(),
  }),
  os: z.object({
    name: z.string().nullable(),
    version: z.string().nullable(),
    major: z.string().nullable(),
  }),
  device: z.object({
    type: UserAgentDeviceTypeSchema.nullable(),
    vendor: z.string().nullable(),
    model: z.string().nullable(),
  }),
  bot: z.boolean(),
});
export type UserAgentDescription = z.infer<typeof UserAgentDescriptionSchema>;
