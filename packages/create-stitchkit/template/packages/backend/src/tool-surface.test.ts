import { afterAll, describe, expect, test } from 'bun:test';
import { assertToolSurface } from 'stitchkit/testing';
import { createSurface } from './surface';
import { toolSurfaceConfig } from './tool-surface';

const surface = await createSurface();
afterAll(() => surface.close());

describe('tool surface gates', () => {
  test('every declared contract operation passes tool-surface checks and schema ratchet', async () => {
    const report = await assertToolSurface(toolSurfaceConfig(surface.features));
    expect(report.ok).toBe(true);
  });
});
