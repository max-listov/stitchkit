import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  type ProcessInstance as PrimitivesProcessInstance,
  ProcessInstanceSchema as PrimitivesProcessInstanceSchema,
} from '../src/entrypoints/primitives';
import {
  type ProcessInstance as ProcessProcessInstance,
  ProcessInstanceSchema as ProcessProcessInstanceSchema,
} from '../src/entrypoints/process';

const PRIMITIVES_ENTRY = resolve(import.meta.dir, '../src/entrypoints/primitives.ts');

describe('stitchkit/primitives ProcessInstanceSchema', () => {
  test('exports the exact same runtime schema and type contract as stitchkit/process', () => {
    expect(PrimitivesProcessInstanceSchema).toBe(ProcessProcessInstanceSchema);

    const linux: PrimitivesProcessInstance = PrimitivesProcessInstanceSchema.parse({
      platform: 'linux',
      bootId: 'boot-uuid-1',
      namespace: 'pid:[4026531836];time:[4026531834]',
      startId: '123456789',
    });
    const darwin: ProcessProcessInstance = PrimitivesProcessInstanceSchema.parse({
      platform: 'darwin',
      bootId: 'darwin-boot-1',
      namespace: 'host',
      startId: '987654321',
    });
    expect(linux.platform).toBe('linux');
    expect(darwin.platform).toBe('darwin');

    for (const invalid of [
      { ...linux, extra: 'disallowed' },
      { ...linux, platform: 'win32' },
      { ...linux, bootId: '' },
      { ...linux, namespace: '' },
      { ...linux, startId: 'abc' },
      { ...linux, startId: '-1' },
    ]) {
      expect(PrimitivesProcessInstanceSchema.safeParse(invalid).success).toBe(false);
    }
  });

  test('bundles cleanly for browser target with zero node:* imports or process access and runs with process undefined', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'stitchkit-primitives-process-instance-'));
    try {
      const entry = join(scratch, 'entry.ts');
      writeFileSync(
        entry,
        [
          `import { ProcessInstanceSchema } from ${JSON.stringify(PRIMITIVES_ENTRY)};`,
          'globalThis.__stitchkitProcessInstanceCheck = {',
          "  ok: ProcessInstanceSchema.parse({ platform: 'linux', bootId: 'boot-1', namespace: 'pid:[1];', startId: '42' }),",
          "  strictRejected: !ProcessInstanceSchema.safeParse({ platform: 'linux', bootId: 'boot-1', namespace: 'pid:[1];', startId: '42', extra: true }).success,",
          '};',
        ].join('\n'),
      );

      const built = await Bun.build({
        entrypoints: [entry],
        target: 'browser',
        format: 'iife',
        minify: false,
      });
      expect(built.success, built.logs.map((log) => log.message).join('\n')).toBe(true);
      expect(built.outputs).toHaveLength(1);
      const output = built.outputs[0];
      if (!output) throw new Error('Expected one browser bundle output');

      const code = await output.text();
      expect(code).not.toMatch(/["']node:[^"']+["']/);
      expect(code).not.toMatch(/\bprocess\./);

      const sandbox: Record<string, unknown> = {};
      const runWithoutProcess = new Function('globalThis', 'process', code);
      runWithoutProcess(sandbox, undefined);

      expect(sandbox.__stitchkitProcessInstanceCheck).toEqual({
        ok: {
          platform: 'linux',
          bootId: 'boot-1',
          namespace: 'pid:[1];',
          startId: '42',
        },
        strictRejected: true,
      });
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
