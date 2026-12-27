/**
 * `stitchkit/testing/macos` — a Mac for the tests of a program that installs its own service: launchd,
 * signatures and Apple's tools over real files, on any system.
 */

export type { TestMacJob } from '../../testing/macos/launchd';
export type { TestMacSignature } from '../../testing/macos/signatures';
export {
  createTestMac,
  type TestMac,
  type TestMacOptions,
} from '../../testing/macos/test-mac';
export type { TestMacProcess } from '../../testing/macos/tools';
