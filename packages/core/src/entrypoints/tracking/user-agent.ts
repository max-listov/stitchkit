/**
 * `stitchkit/tracking/user-agent` — the browser, the OS and the device a
 * User-Agent string names, in the spellings applications store. A pure function
 * for a browser or a server, with no dependency beyond `zod`; a crawler is what
 * `isBotUserAgent` refuses. → ADR 0368.
 */
export { describeUserAgent } from '../../tracking/user-agent/describe';
export {
  type UserAgentDescription,
  UserAgentDescriptionSchema,
  type UserAgentDeviceType,
  UserAgentDeviceTypeSchema,
} from '../../tracking/user-agent/schema';
