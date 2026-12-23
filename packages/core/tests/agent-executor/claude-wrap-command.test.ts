import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { EngineProcessCommandSpec } from '../../src/entrypoints/agent-executor';
import { createClaudeCliDriver } from '../../src/entrypoints/agent-executor/claude';
import {
  type ClaudeSdkDriverConfig,
  createClaudeSdkDriver,
} from '../../src/entrypoints/agent-executor/claude-sdk';
import {
  createProcessSandbox,
  SandboxError,
} from '../../src/entrypoints/agent-runtime/sandbox';
import { isZombieProcessSync } from '../../src/internal/process-identity';
import { instanceOf } from '../support/narrow';
import { reapAfterEachTest, trackPidFile } from '../support/process-reaper';
import { until } from '../support/until';

reapAfterEachTest();

const FAKE_CLAUDE = fileURLToPath(
  new URL('../fixtures/fake-claude-engine.ts', import.meta.url),
);

const bwrapSupported =
  process.platform === 'linux' &&
  spawnSync('/usr/bin/bwrap', [
    '--unshare-all',
    '--ro-bind',
    '/usr',
    '/usr',
    '--ro-bind',
    '/lib',
    '/lib',
    '--ro-bind-try',
    '/lib64',
    '/lib64',
    '--',
    '/usr/bin/true',
  ]).status === 0;

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  // Under PR_SET_CHILD_SUBREAPER (test-leak-gate.ts), an exited grandchild stays
  // as an unreaped zombie until the test process exits, and kill(pid, 0) still succeeds.
  return !isZombieProcessSync(pid);
}

/** Build a fake SDK `query` that synchronously invokes `options.spawnClaudeCodeProcess` like the real SDK. */
function spawningSdkQuery(
  script: string,
  cwd: string,
): {
  query: ClaudeSdkDriverConfig['query'];
  stdoutChunks: string[];
} {
  const stdoutChunks: string[] = [];
  const query: ClaudeSdkDriverConfig['query'] = ({ prompt, options }) => {
    const child = options?.spawnClaudeCodeProcess?.({
      command: process.execPath,
      args: ['-e', script],
      cwd,
      env: options.env ?? {},
      signal: options.abortController?.signal ?? new AbortController().signal,
    });
    child?.stdout.on('data', (chunk: Buffer | string) => {
      stdoutChunks.push(String(chunk));
    });
    // biome-ignore lint/correctness/useYield: synthetic query stays open until close().
    async function* stream(): AsyncGenerator<unknown> {
      for await (const _msg of prompt) {
        // Hold stream open until closed.
      }
    }
    const records = stream();
    return {
      [Symbol.asyncIterator]: () => records,
      interrupt: async () => undefined,
      initializationResult: async () => ({
        commands: [],
        agents: [],
        output_style: 'default',
        available_output_styles: ['default'],
        models: [],
        account: {},
      }),
      close: () => {
        child?.kill('SIGTERM');
      },
    };
  };
  return { query, stdoutChunks };
}

describe('Claude SDK & Claude CLI wrapCommand hook', () => {
  test('ClaudeSdkDriverConfig.wrapCommand wraps Claude Code startup, preserves providerPid and clean close(), wraps probeCapabilities, and fails closed on SANDBOX_UNAVAILABLE', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sk-claude-sdk-wrap-'));
    try {
      const home = join(root, 'home');
      const markerPath = join(root, 'marker.json');
      const pidFile = join(root, 'child.pid');
      await mkdir(home, { recursive: true });
      trackPidFile(pidFile);

      const childScript = `
        const fs = require('node:fs');
        fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
        fs.writeFileSync(${JSON.stringify(markerPath)}, JSON.stringify({
          pid: process.pid,
          marker: process.env.STITCHKIT_WRAPPED_MARKER ?? null,
        }));
        process.stdout.write('wrapped-ready\\n');
        process.on('SIGTERM', () => setTimeout(() => process.exit(0), 120));
        setInterval(() => {}, 1000);
      `;

      const seenCommands: EngineProcessCommandSpec[] = [];
      const pids: number[] = [];
      const { query, stdoutChunks } = spawningSdkQuery(childScript, root);

      const driver = createClaudeSdkDriver({
        query,
        sdkVersion: '0.3.332',
        ambient: { PATH: process.env.PATH, HOME: root },
        onProviderPid: (pid) => pids.push(pid),
        wrapCommand: async (command) => {
          seenCommands.push(command);
          return {
            ...command,
            env: { ...command.env, STITCHKIT_WRAPPED_MARKER: 'claude-sdk-wrapped' },
          };
        },
      });

      const session = await driver.open({
        profile: { profileId: 'p', engine: 'claude-sdk', home },
        cwd: root,
      });

      expect(seenCommands).toHaveLength(1);
      expect(seenCommands[0]?.executable).toBe(process.execPath);
      await until(() => existsSync(markerPath), 'wrapped child marker', 10_000);
      await until(
        () => stdoutChunks.join('').includes('wrapped-ready'),
        'wrapped stdout',
        10_000,
      );

      const marker: { pid: number; marker: string | null } = JSON.parse(
        readFileSync(markerPath, 'utf8'),
      );
      expect(marker.marker).toBe('claude-sdk-wrapped');
      expect(pids).toHaveLength(1);
      expect(session.providerPid).toBe(pids[0]);
      expect(session.providerPid).toBeGreaterThan(0);

      const leaderPid = session.providerPid ?? -1;
      await session.close();
      expect(isProcessAlive(marker.pid)).toBe(false);
      expect(isProcessAlive(leaderPid)).toBe(false);

      // probeCapabilities also wraps its spawned process and never fires session onProviderPid.
      const probe = await driver.probeCapabilities({
        profile: { profileId: 'p', engine: 'claude-sdk', home },
        cwd: root,
      });
      expect(probe.initializationResult).toBeDefined();
      expect(seenCommands).toHaveLength(2);
      expect(pids).toHaveLength(1);

      // Fail-closed: unavailable sandbox aborts open() and probeCapabilities() without launching child.
      const sentinelPath = join(root, 'must-not-exist');
      const sentinelScript = `require('node:fs').writeFileSync(${JSON.stringify(sentinelPath)}, 'leaked');`;
      const failingSandbox = createProcessSandbox(
        {
          profile: 'workspace-strict',
          workspace: root,
          bwrapExecutable: '/nonexistent/missing-bwrap',
        },
        { platform: 'linux' },
      );
      const failingDriver = createClaudeSdkDriver({
        query: spawningSdkQuery(sentinelScript, root).query,
        sdkVersion: '0.3.332',
        wrapCommand: failingSandbox.wrapCommand,
      });

      let openError: unknown;
      try {
        await failingDriver.open({
          profile: { profileId: 'p', engine: 'claude-sdk', home },
          cwd: root,
        });
      } catch (error) {
        openError = error;
      }
      expect(openError).toBeInstanceOf(SandboxError);
      expect(instanceOf(openError, SandboxError).code).toBe('SANDBOX_UNAVAILABLE');
      expect(existsSync(sentinelPath)).toBe(false);

      let probeError: unknown;
      try {
        await failingDriver.probeCapabilities({
          profile: { profileId: 'p', engine: 'claude-sdk', home },
          cwd: root,
        });
      } catch (error) {
        probeError = error;
      }
      expect(probeError).toBeInstanceOf(SandboxError);
      expect(instanceOf(probeError, SandboxError).code).toBe('SANDBOX_UNAVAILABLE');
      expect(existsSync(sentinelPath)).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('ClaudeCliDriverConfig.wrapCommand wraps CLI session and probes, preserves clean close(), and fails closed on SANDBOX_UNAVAILABLE', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sk-claude-cli-wrap-'));
    try {
      const home = join(root, 'home');
      const scenarioPath = join(root, 'scenario.json');
      const pidFile = join(root, 'cli.pid');
      await mkdir(home, { recursive: true });
      trackPidFile(pidFile);
      await writeFile(
        scenarioPath,
        JSON.stringify({
          steps: [
            {
              do: 'emit',
              record: {
                type: 'result',
                subtype: 'success',
                is_error: false,
                result: 'ok',
              },
            },
          ],
        }),
      );

      const seenCommands: EngineProcessCommandSpec[] = [];
      const driver = createClaudeCliDriver({
        executable: process.execPath,
        prefixArgs: [FAKE_CLAUDE],
        ambient: { PATH: process.env.PATH, HOME: root },
        wrapCommand: async (command) => {
          seenCommands.push(command);
          return {
            ...command,
            env: { ...command.env, STITCHKIT_WRAPPED_MARKER: 'claude-cli-wrapped' },
          };
        },
      });

      const info = await driver.info();
      expect(info.version).toBe('9.9.9');
      expect(seenCommands).toHaveLength(1);

      const session = await driver.open({
        profile: {
          profileId: 'p',
          engine: 'claude-cli',
          home,
          env: { FAKE_ENGINE_SCENARIO: scenarioPath, FAKE_ENGINE_PID_FILE: pidFile },
        },
        cwd: root,
      });
      expect(seenCommands).toHaveLength(2);

      const turn = await session.startTurn({
        turnId: 't-1',
        clientId: crypto.randomUUID(),
        input: [{ type: 'text', text: 'hello' }],
      });
      const types: string[] = [];
      for await (const delta of turn.deltas) types.push(delta.type);
      expect(types).toContain('turn-end');

      const childPid = Number(readFileSync(pidFile, 'utf8'));
      expect(childPid).toBeGreaterThan(0);
      await session.close();
      expect(isProcessAlive(childPid)).toBe(false);

      // Fail-closed: unavailable sandbox rejects open() without launching CLI binary.
      const sentinelPid = join(root, 'must-not-spawn.pid');
      const failingSandbox = createProcessSandbox(
        {
          profile: 'workspace-strict',
          workspace: root,
          bwrapExecutable: '/nonexistent/missing-bwrap',
        },
        { platform: 'linux' },
      );
      const failingDriver = createClaudeCliDriver({
        executable: process.execPath,
        prefixArgs: [FAKE_CLAUDE],
        wrapCommand: failingSandbox.wrapCommand,
      });
      let openError: unknown;
      try {
        await failingDriver.open({
          profile: {
            profileId: 'p',
            engine: 'claude-cli',
            home,
            env: {
              FAKE_ENGINE_SCENARIO: scenarioPath,
              FAKE_ENGINE_PID_FILE: sentinelPid,
            },
          },
          cwd: root,
        });
      } catch (error) {
        openError = error;
      }
      expect(openError).toBeInstanceOf(SandboxError);
      expect(instanceOf(openError, SandboxError).code).toBe('SANDBOX_UNAVAILABLE');
      expect(existsSync(sentinelPid)).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test.skipIf(!bwrapSupported)(
    'createProcessSandbox.wrapCommand runs real Linux Bubblewrap around Claude SDK and Claude CLI drivers end-to-end',
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'sk-claude-bwrap-'));
      try {
        const workspace = join(root, 'workspace');
        const secretDir = join(root, 'host-secret');
        const binDir = join(root, 'bin');
        const sdkHome = join(root, 'sdk-home');
        const cliHome = join(root, 'cli-home');
        await mkdir(workspace, { recursive: true });
        await mkdir(secretDir, { recursive: true });
        await mkdir(binDir, { recursive: true });
        await mkdir(sdkHome, { recursive: true });
        await mkdir(cliHome, { recursive: true });
        const secretFile = join(secretDir, 'token.txt');
        await writeFile(secretFile, 'host-only-secret');

        const built = await Bun.build({
          entrypoints: [FAKE_CLAUDE],
          outdir: binDir,
          target: 'bun',
        });
        expect(built.success).toBe(true);
        const bundledClaude = join(binDir, 'fake-claude-engine.js');

        const sandbox = createProcessSandbox({
          profile: 'workspace-strict',
          workspace,
          writableDirs: [sdkHome, cliHome],
          readOnlyPaths: [dirname(process.execPath), binDir],
          network: 'deny',
        });

        // 1. Claude SDK inside real bwrap: workspace writable, unmounted host secret hidden, clean teardown.
        const sdkProofPath = join(workspace, 'sdk-bwrap-proof.json');
        const sdkScript = `
          const fs = require('node:fs');
          fs.writeFileSync(${JSON.stringify(sdkProofPath)}, JSON.stringify({
            secretVisible: fs.existsSync(${JSON.stringify(secretFile)}),
            cwd: process.cwd(),
          }));
          process.stdout.write('bwrap-sdk-ok\\n');
          setInterval(() => {}, 1000);
        `;
        const sdkPids: number[] = [];
        const { query, stdoutChunks } = spawningSdkQuery(sdkScript, workspace);
        const sdkDriver = createClaudeSdkDriver({
          query,
          sdkVersion: '0.3.332',
          ambient: { PATH: '/usr/bin:/bin', HOME: sdkHome },
          onProviderPid: (pid) => sdkPids.push(pid),
          wrapCommand: sandbox.wrapCommand,
        });
        const sdkSession = await sdkDriver.open({
          profile: { profileId: 'sdk-bwrap', engine: 'claude-sdk', home: sdkHome },
          cwd: workspace,
        });
        await until(() => existsSync(sdkProofPath), 'sdk bwrap proof', 10_000);
        await until(
          () => stdoutChunks.join('').includes('bwrap-sdk-ok'),
          'sdk stdout',
          10_000,
        );
        expect(JSON.parse(readFileSync(sdkProofPath, 'utf8'))).toEqual({
          secretVisible: false,
          cwd: workspace,
        });
        expect(sdkPids[0]).toBeGreaterThan(0);
        await sdkSession.close();
        expect(isProcessAlive(sdkPids[0] ?? -1)).toBe(false);

        // 2. Claude CLI inside real bwrap: info() works from outside workspace, session completes turn and closes cleanly.
        const cliScenario = join(workspace, 'cli-scenario.json');
        await writeFile(
          cliScenario,
          JSON.stringify({
            steps: [
              {
                do: 'emit',
                record: {
                  type: 'result',
                  subtype: 'success',
                  is_error: false,
                  result: 'ok',
                },
              },
            ],
          }),
        );
        const cliDriver = createClaudeCliDriver({
          executable: process.execPath,
          prefixArgs: [bundledClaude],
          ambient: { PATH: '/usr/bin:/bin', HOME: cliHome },
          wrapCommand: sandbox.wrapCommand,
        });
        expect((await cliDriver.info()).version).toBe('9.9.9');
        const cliSession = await cliDriver.open({
          profile: {
            profileId: 'cli-bwrap',
            engine: 'claude-cli',
            home: cliHome,
            env: { FAKE_ENGINE_SCENARIO: cliScenario },
          },
          cwd: workspace,
        });
        const cliTurn = await cliSession.startTurn({
          turnId: 't-cli-bwrap',
          clientId: crypto.randomUUID(),
          input: [{ type: 'text', text: 'inside bwrap' }],
        });
        const cliTypes: string[] = [];
        for await (const delta of cliTurn.deltas) cliTypes.push(delta.type);
        expect(cliTypes).toContain('turn-end');
        await cliSession.close();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  test('open({ signal }) forwards signal into wrapCommand and aborts pending wrapping promptly for Claude SDK and Claude CLI', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sk-claude-wrap-abort-'));
    try {
      const home = join(root, 'home');
      await mkdir(home, { recursive: true });

      const seenSignals: (AbortSignal | undefined)[] = [];
      let onEnter: (() => void) | undefined;
      const hangingWrap = async (command: EngineProcessCommandSpec) => {
        seenSignals.push(command.signal);
        onEnter?.();
        return await new Promise<EngineProcessCommandSpec>((_resolve, reject) => {
          command.signal?.addEventListener(
            'abort',
            () => reject(command.signal?.reason),
            {
              once: true,
            },
          );
        });
      };

      const sdkEntered = Promise.withResolvers<void>();
      onEnter = sdkEntered.resolve;
      const sdkController = new AbortController();
      const sdkDriver = createClaudeSdkDriver({
        query: spawningSdkQuery('process.exit(0)', root).query,
        sdkVersion: '0.3.332',
        wrapCommand: hangingWrap,
      });
      const sdkReason = new Error('claude-sdk-open-cancelled');
      const sdkOpen = sdkDriver.open({
        profile: { profileId: 'p', engine: 'claude-sdk', home },
        cwd: root,
        signal: sdkController.signal,
      });
      await sdkEntered.promise;
      sdkController.abort(sdkReason);
      await expect(sdkOpen).rejects.toBe(sdkReason);

      const cliEntered = Promise.withResolvers<void>();
      onEnter = cliEntered.resolve;
      const cliController = new AbortController();
      const cliDriver = createClaudeCliDriver({
        executable: process.execPath,
        prefixArgs: [FAKE_CLAUDE],
        wrapCommand: hangingWrap,
      });
      const cliReason = new Error('claude-cli-open-cancelled');
      const cliOpen = cliDriver.open({
        profile: { profileId: 'p', engine: 'claude-cli', home },
        cwd: root,
        signal: cliController.signal,
      });
      await cliEntered.promise;
      cliController.abort(cliReason);
      await expect(cliOpen).rejects.toBe(cliReason);

      expect(seenSignals).toHaveLength(2);
      expect(
        seenSignals.every((signal) => signal instanceof AbortSignal && signal.aborted),
      ).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
