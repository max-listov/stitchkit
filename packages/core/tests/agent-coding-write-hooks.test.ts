import { afterEach, describe, expect, test } from 'bun:test';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import {
  type AgentCodingToolDefinition,
  createAgentCodingTools,
  createAgentFileCheckpoints,
  createMemoryFileCheckpointStore,
  createTypeScriptDiagnosticsHook,
} from '../src/entrypoints/agent-runtime/coding-tools';

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const action of cleanup.splice(0)) await action();
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function toolByName(
  tools: readonly AgentCodingToolDefinition[],
  name: string,
): AgentCodingToolDefinition {
  const found = tools.find((tool) => tool.name === name);
  if (!found) throw new Error(`Expected tool ${name}`);
  return found;
}

const WriteOutputSchema = z.object({
  path: z.string(),
  bytes: z.number(),
  createdDirectories: z.array(z.string()),
  diagnostics: z.string().optional(),
});

const EditOutputSchema = z.object({
  path: z.string(),
  baseSha256: z.string(),
  sha256: z.string(),
  replacements: z.number(),
  bytes: z.number(),
  applied: z.boolean(),
  diagnostics: z.string().optional(),
});

describe('coding tool writeHooks and TypeScript diagnostics', () => {
  test('writeHooks run beforeWrite and afterWrite in order for write_file and edit_file, abort on beforeWrite error, and skip dryRun', async () => {
    const root = await makeTempDir('stitchkit-write-hooks-');
    const events: string[] = [];
    let blockNext = false;
    const tools = createAgentCodingTools({
      root,
      authorize: () => true,
      writeHooks: [
        {
          beforeWrite(ctx) {
            events.push(`before-1:${ctx.operation}:${ctx.path}`);
            if (blockNext) throw new Error('blocked by pre-write guard');
          },
          afterWrite(ctx) {
            events.push(`after-1:${ctx.operation}:${ctx.path}`);
            return { diagnostics: 'note from hook 1' };
          },
        },
        {
          beforeWrite(ctx) {
            events.push(`before-2:${ctx.operation}:${ctx.path}`);
          },
          afterWrite(ctx) {
            events.push(`after-2:${ctx.operation}:${ctx.path}`);
            return { diagnostics: 'note from hook 2' };
          },
        },
      ],
    });
    const writeTool = toolByName(tools, 'write_file');
    const editTool = toolByName(tools, 'edit_file');

    const wrote = WriteOutputSchema.parse(
      await writeTool.handler({
        params: undefined,
        input: { path: 'sample.txt', content: 'hello world', overwrite: false },
      }),
    );
    expect(wrote.diagnostics).toBe('note from hook 1\n\nnote from hook 2');
    expect(events).toEqual([
      'before-1:write_file:sample.txt',
      'before-2:write_file:sample.txt',
      'after-1:write_file:sample.txt',
      'after-2:write_file:sample.txt',
    ]);

    events.length = 0;
    const dryRunResult = EditOutputSchema.parse(
      await editTool.handler({
        params: undefined,
        input: {
          path: 'sample.txt',
          oldText: 'world',
          newText: 'planet',
          replaceAll: false,
          dryRun: true,
        },
      }),
    );
    expect(dryRunResult.applied).toBe(false);
    expect(dryRunResult.diagnostics).toBeUndefined();
    expect(events).toEqual([]);

    const edited = EditOutputSchema.parse(
      await editTool.handler({
        params: undefined,
        input: {
          path: 'sample.txt',
          oldText: 'world',
          newText: 'planet',
          replaceAll: false,
          dryRun: false,
        },
      }),
    );
    expect(edited.applied).toBe(true);
    expect(edited.diagnostics).toBe('note from hook 1\n\nnote from hook 2');
    expect(events).toEqual([
      'before-1:edit_file:sample.txt',
      'before-2:edit_file:sample.txt',
      'after-1:edit_file:sample.txt',
      'after-2:edit_file:sample.txt',
    ]);

    events.length = 0;
    blockNext = true;
    await expect(
      editTool.handler({
        params: undefined,
        input: {
          path: 'sample.txt',
          oldText: 'planet',
          newText: 'galaxy',
          replaceAll: false,
          dryRun: false,
        },
      }),
    ).rejects.toThrow('blocked by pre-write guard');
    expect(await readFile(path.join(root, 'sample.txt'), 'utf8')).toBe('hello planet');
    expect(events).toEqual(['before-1:edit_file:sample.txt']);
  });

  test('createTypeScriptDiagnosticsHook reports plain-text TS errors on write_file and edit_file and clears when fixed', async () => {
    const root = await makeTempDir('stitchkit-ts-diag-');
    await writeFile(
      path.join(root, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          noEmit: true,
          target: 'ES2022',
          module: 'ESNext',
          skipLibCheck: true,
        },
        include: ['src/**/*.ts'],
      }),
    );
    const tscBinary = path.resolve(import.meta.dir, '../../../node_modules/.bin/tsc');
    const hook = createTypeScriptDiagnosticsHook({
      tscPath: tscBinary,
      timeoutMs: 15_000,
      maxDiagnostics: 2,
    });
    const tools = createAgentCodingTools({
      root,
      authorize: () => true,
      writeHooks: hook,
    });
    const writeTool = toolByName(tools, 'write_file');
    const editTool = toolByName(tools, 'edit_file');

    const badWrite = WriteOutputSchema.parse(
      await writeTool.handler({
        params: undefined,
        input: {
          path: 'src/broken.ts',
          content: [
            'export const a: number = "not a number";',
            'export const b: string = 123;',
            'export const c: boolean = "still wrong";',
          ].join('\n'),
          overwrite: true,
        },
      }),
    );
    expect(badWrite.diagnostics).toBeDefined();
    expect(badWrite.diagnostics).toContain('TS2322');
    expect(badWrite.diagnostics).toContain('... and 1 more diagnostic(s)');
    expect(badWrite.diagnostics).not.toContain('\x1b[');

    const fixedEdit = EditOutputSchema.parse(
      await editTool.handler({
        params: undefined,
        input: {
          path: 'src/broken.ts',
          oldText: [
            'export const a: number = "not a number";',
            'export const b: string = 123;',
            'export const c: boolean = "still wrong";',
          ].join('\n'),
          newText: [
            'export const a: number = 1;',
            'export const b: string = "ok";',
            'export const c: boolean = true;',
          ].join('\n'),
          replaceAll: false,
          dryRun: false,
        },
      }),
    );
    expect(fixedEdit.diagnostics).toBeUndefined();

    // Non-TS files are skipped silently without running tsc.
    const txtWrite = WriteOutputSchema.parse(
      await writeTool.handler({
        params: undefined,
        input: { path: 'notes.txt', content: 'plain text', overwrite: true },
      }),
    );
    expect(txtWrite.diagnostics).toBeUndefined();
  });

  test('createTypeScriptDiagnosticsHook respects extensions, unavailableMessage, and custom loadTypeScript compiler API', async () => {
    const root = await makeTempDir('stitchkit-ts-options-');
    const missingConfigHook = createTypeScriptDiagnosticsHook({
      extensions: ['.mts'],
      unavailableMessage: 'Custom TS unavailable notice.',
    });
    const tools = createAgentCodingTools({
      root,
      authorize: () => true,
      writeHooks: missingConfigHook,
    });
    const writeTool = toolByName(tools, 'write_file');

    // `.ts` is ignored when `extensions` is narrowed to `['.mts']`.
    const ignoredTs = WriteOutputSchema.parse(
      await writeTool.handler({
        params: undefined,
        input: {
          path: 'ignored.ts',
          content: 'const x: number = "bad";',
          overwrite: true,
        },
      }),
    );
    expect(ignoredTs.diagnostics).toBeUndefined();

    // `.mts` without a tsconfig.json returns the explicit unavailableMessage instead of silence.
    const missingTsConfig = WriteOutputSchema.parse(
      await writeTool.handler({
        params: undefined,
        input: { path: 'checked.mts', content: 'export const x = 1;', overwrite: true },
      }),
    );
    expect(missingTsConfig.diagnostics).toBe('Custom TS unavailable notice.');

    // Custom JS compiler API loader (TypeScript 5/6 style LanguageService) is exercised directly.
    await writeFile(
      path.join(root, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: {} }),
    );
    let loaderCalls = 0;
    const customApiHook = createTypeScriptDiagnosticsHook({
      loadTypeScript: async () => {
        loaderCalls += 1;
        return {
          sys: {
            fileExists: () => true,
            readFile: () => '{}',
            readDirectory: () => [],
            getCurrentDirectory: () => root,
            newLine: '\n',
            useCaseSensitiveFileNames: true,
          },
          readConfigFile: () => ({ config: {} }),
          parseJsonConfigFileContent: () => ({ fileNames: [], options: {} }),
          ScriptSnapshot: { fromString: (text: string) => ({ text }) },
          getDefaultLibFilePath: () => 'lib.d.ts',
          createLanguageService: () => ({
            getSyntacticDiagnostics: () => [],
            getSemanticDiagnostics: (fileName: string) => [
              {
                file: {
                  fileName,
                  getLineAndCharacterOfPosition: () => ({ line: 0, character: 6 }),
                },
                start: 6,
                code: 2322,
                messageText: 'Type string is not assignable to type number.',
              },
            ],
            dispose: () => undefined,
          }),
          flattenDiagnosticMessageText: (
            msg: string | { messageText: string } | undefined,
          ) => (typeof msg === 'string' ? msg : (msg?.messageText ?? '')),
        };
      },
    });
    const apiTools = createAgentCodingTools({
      root,
      authorize: () => true,
      writeHooks: customApiHook,
    });
    const apiWrite = WriteOutputSchema.parse(
      await toolByName(apiTools, 'write_file').handler({
        params: undefined,
        input: {
          path: 'api-check.ts',
          content: 'export const n: number = "x";',
          overwrite: true,
        },
      }),
    );
    expect(loaderCalls).toBe(1);
    expect(apiWrite.diagnostics).toContain('api-check.ts(1,7): error TS2322:');
  });

  test('file checkpoints compose with write_file, edit_file, and TypeScript diagnostics through writeHooks', async () => {
    const root = await makeTempDir('stitchkit-hook-compose-');
    const recoveryRoot = await makeTempDir('stitchkit-hook-recovery-');
    await writeFile(path.join(root, 'keep.ts'), 'export const value: number = 1;\n');
    await chmod(path.join(root, 'keep.ts'), 0o640);
    await writeFile(
      path.join(root, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { strict: true, noEmit: true } }),
    );
    const checkpoints = createAgentFileCheckpoints({
      store: createMemoryFileCheckpointStore(),
      recoveryRoot,
    });
    cleanup.push(() => checkpoints.close());
    const identity = { conversationId: 'conv-1', runId: 'run-1' };
    const tscBinary = path.resolve(import.meta.dir, '../../../node_modules/.bin/tsc');
    const tools = createAgentCodingTools({
      root,
      authorize: () => true,
      writeHooks: [
        checkpoints.writeHooks(identity, root),
        createTypeScriptDiagnosticsHook({ tscPath: tscBinary }),
      ],
    });

    const editRes = EditOutputSchema.parse(
      await toolByName(tools, 'edit_file').handler({
        params: undefined,
        input: {
          path: 'keep.ts',
          oldText: '1',
          newText: '"broken"',
          replaceAll: false,
          dryRun: false,
        },
      }),
    );
    expect(editRes.diagnostics).toContain('TS2322');

    await toolByName(tools, 'write_file').handler({
      params: undefined,
      input: { path: 'added.ts', content: 'export const extra = 2;\n', overwrite: false },
    });

    const preview = await checkpoints.preview(identity);
    expect(preview.coverage).toBe('write_file/edit_file');
    expect(preview.coverageNote).toContain('shell commands');
    expect(preview.files.map((f) => [f.path, f.conflict])).toEqual([
      ['keep.ts', null],
      ['added.ts', null],
    ]);

    const receipt = await checkpoints.revert({
      ...identity,
      revision: preview.revision,
      requestKey: crypto.randomUUID(),
    });
    expect(receipt.restored).toEqual(['keep.ts', 'added.ts']);
    expect(await readFile(path.join(root, 'keep.ts'), 'utf8')).toBe(
      'export const value: number = 1;\n',
    );
    await expect(readFile(path.join(root, 'added.ts'), 'utf8')).rejects.toThrow();
  });
});
