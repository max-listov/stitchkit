import { describe, expect, test } from 'bun:test';
import { assertToolSurface } from 'stitchkit/testing';
import { createToolSurfaceConfig } from './tool-surface';

describe('tool surface gates', () => {
  test('every declared contract operation passes tool-surface checks and schema ratchet', async () => {
    const report = await assertToolSurface(await createToolSurfaceConfig());
    expect(report.ok).toBe(true);
  });
});
