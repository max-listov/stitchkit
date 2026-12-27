/**
 * `stitchkit/testing/systemd` — a systemd for the tests of a program that installs its own service, over
 * real files, on any system.
 */

export {
  createTestSystemd,
  type TestSystemd,
} from '../../testing/systemd/test-systemd';
export type { TestSystemdUnit } from '../../testing/systemd/units';
