/**
 * Architectural parity gate across all `agent-executor` drivers:
 * every driver that spawns a child process must accept `wrapCommand` (compatible with
 * `createProcessSandbox(...).wrapCommand`), validate it eagerly, and route every process spawn
 * through `resolveWrappedEngineCommand` so no driver can silently bypass OS sandboxing.
 */
import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import type { EngineProcessWrapCommand } from '../../src/entrypoints/agent-executor';
import {
  type AcpDriverConfig,
  createAcpDriver,
} from '../../src/entrypoints/agent-executor/acp';
import {
  type ClaudeCliDriverConfig,
  createClaudeCliDriver,
} from '../../src/entrypoints/agent-executor/claude';
import {
  type ClaudeSdkDriverConfig,
  createClaudeSdkDriver,
} from '../../src/entrypoints/agent-executor/claude-sdk';
import {
  type CodexDriverConfig,
  createCodexDriver,
} from '../../src/entrypoints/agent-executor/codex';
import type { ProcessSandbox } from '../../src/entrypoints/agent-runtime/sandbox';

const AGENT_EXECUTOR_ROOT = resolve(import.meta.dir, '../../src/agent-executor');

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'testing') continue;
      out.push(...walkTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out.sort();
}

describe('agent-executor wrapCommand driver parity', () => {
  test('every process-spawning file in src/agent-executor routes through resolveWrappedEngineCommand', () => {
    const files = walkTsFiles(AGENT_EXECUTOR_ROOT);
    const spawners: string[] = [];
    const unwrapped: string[] = [];

    for (const file of files) {
      const rel = relative(AGENT_EXECUTOR_ROOT, file);
      if (rel === 'engine-process.ts') continue;
      const source = readFileSync(file, 'utf8');
      const spawnsDirectly =
        /\bspawnEngineProcess\s*\(/.test(source) ||
        /\bstreamNativeCommand\s*\(/.test(source) ||
        /\brunNativeCommand\s*\(/.test(source);
      if (!spawnsDirectly) continue;
      spawners.push(rel);
      if (!/\bresolveWrappedEngineCommand\s*\(/.test(source)) {
        unwrapped.push(rel);
      }
    }

    // Positive control: the scan sees all 4 drivers plus shared runEngineCli.
    expect(spawners).toEqual([
      'acp/v1-connect.ts',
      'claude-sdk/engine-spawn.ts',
      'claude/session.ts',
      'codex/connect.ts',
      'session-primitives.ts',
    ]);
    expect(unwrapped).toEqual([]);
  });

  test('every process-spawning driver config accepts ProcessSandbox.wrapCommand and rejects non-functions eagerly', () => {
    type AssertAssignable<To, _From extends To> = true;
    const _checks: [
      AssertAssignable<AcpDriverConfig['wrapCommand'], ProcessSandbox['wrapCommand']>,
      AssertAssignable<CodexDriverConfig['wrapCommand'], ProcessSandbox['wrapCommand']>,
      AssertAssignable<
        ClaudeSdkDriverConfig['wrapCommand'],
        ProcessSandbox['wrapCommand']
      >,
      AssertAssignable<
        ClaudeCliDriverConfig['wrapCommand'],
        ProcessSandbox['wrapCommand']
      >,
    ] = [true, true, true, true];
    expect(_checks).toHaveLength(4);

    // Runtime negative control: non-function wrapCommand fails fast at driver creation for every driver.
    const invalidWrap: EngineProcessWrapCommand = JSON.parse('"not-a-function"');
    const dummyQuery: ClaudeSdkDriverConfig['query'] = () => {
      throw new Error('unused');
    };
    expect(() =>
      createAcpDriver({ executable: 'acp', args: [], wrapCommand: invalidWrap }),
    ).toThrow(/wrapCommand must be a function/);
    expect(() => createCodexDriver({ wrapCommand: invalidWrap })).toThrow(
      /wrapCommand must be a function/,
    );
    expect(() =>
      createClaudeSdkDriver({
        query: dummyQuery,
        sdkVersion: '0.3.332',
        wrapCommand: invalidWrap,
      }),
    ).toThrow(/wrapCommand must be a function/);
    expect(() => createClaudeCliDriver({ wrapCommand: invalidWrap })).toThrow(
      /wrapCommand must be a function/,
    );

    // Claude SDK also refuses ambiguous combination of wrapCommand and custom spawnClaudeCodeProcess.
    expect(() =>
      createClaudeSdkDriver({
        query: dummyQuery,
        sdkVersion: '0.3.332',
        wrapCommand: (cmd) => cmd,
        spawnClaudeCodeProcess: () => {
          throw new Error('unused');
        },
      }),
    ).toThrow(/wrapCommand cannot be combined with spawnClaudeCodeProcess/);
  });
});
