/**
 * Regression suite for `probeClaudeSdkCapabilities` settings delivery and child process lifecycle:
 * - explicit `settingsDelivery: 'argv'` alongside `{ disableAllHooks: true }` avoids
 *   `CLAUDE_SDK_SETTINGS_ARGV_DEPRECATED` on `@anthropic-ai/claude-agent-sdk >= 0.3.346` while
 *   keeping compatibility with older SDKs and older Claude Code binaries;
 * - default probing without `wrapCommand` or `onProviderPid` still spawns through
 *   `stitchkit/process` (`ownerLoss: 'terminate'`), waits for real child exit in `finally`, and
 *   never fires session-level `onProviderPid`.
 */
import { describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import type { Options, SpawnedProcess } from '@anthropic-ai/claude-agent-sdk';
import {
  type ClaudeSdkDriverConfig,
  createClaudeSdkDriver,
} from '../../src/entrypoints/agent-executor/claude-sdk';
import { probeLiveness } from '../../src/internal/process-identity';
import { inScratch } from '../support/engine-driver-harness';
import { reapAfterEachTest, trackPidFile, trackProcess } from '../support/process-reaper';
import { observe, until } from '../support/until';

reapAfterEachTest();

const CORE_ROOT = resolve(import.meta.dir, '../..');
const CLAUDE_SDK_ENTRY = resolve(
  CORE_ROOT,
  'src/entrypoints/agent-executor/claude-sdk.ts',
);

function pidIn(path: string): number | undefined {
  if (!existsSync(path)) return undefined;
  const pid = Number(readFileSync(path, 'utf8'));
  return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
}

/** Run a short Bun child script tracked by the process reaper and collect its JSON stdout + stderr. */
async function runTrackedBun(
  scriptPath: string,
  cwd: string,
): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, [scriptPath], {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  trackProcess(child.pid);
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  child.stdout?.on('data', (chunk: Buffer | string) => stdoutChunks.push(String(chunk)));
  child.stderr?.on('data', (chunk: Buffer | string) => stderrChunks.push(String(chunk)));
  const exitCode = await new Promise<number | null>((resolveExit, rejectExit) => {
    child.once('error', rejectExit);
    child.once('exit', (code) => resolveExit(code));
  });
  return {
    exitCode,
    stdout: stdoutChunks.join(''),
    stderr: stderrChunks.join(''),
  };
}

/** Fake SDK query that spawns the real child through `options.spawnClaudeCodeProcess` and stops it on `close()`. */
function createSpawningProbeQuery(
  pidFile: string,
  trapDelayMs: number,
  cwd: string,
): {
  query: ClaudeSdkDriverConfig['query'];
  seenOptions: Array<Options | undefined>;
} {
  const seenOptions: Array<Options | undefined> = [];
  const childScript = `
    const fs = require('node:fs');
    process.on('SIGTERM', () => setTimeout(() => process.exit(0), ${trapDelayMs}));
    fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
    setInterval(() => {}, 1000);
  `;
  const query: ClaudeSdkDriverConfig['query'] = ({ prompt, options }) => {
    seenOptions.push(options);
    const child = options?.spawnClaudeCodeProcess?.({
      command: process.execPath,
      args: ['-e', childScript],
      cwd,
      env: options.env ?? {},
      signal: options.abortController?.signal ?? new AbortController().signal,
    });
    // biome-ignore lint/correctness/useYield: synthetic probe stays open until close().
    async function* run(): AsyncGenerator<unknown> {
      for await (const _msg of prompt) {
        // Never yields during capability probe.
      }
    }
    const records = run();
    return {
      [Symbol.asyncIterator]: () => records,
      interrupt: async () => undefined,
      initializationResult: async () => {
        // The file exists before `writeFileSync` puts the pid in it: wait for the pid itself.
        await until(() => pidIn(pidFile) !== undefined, 'probe child started', 10_000);
        return {
          commands: [],
          agents: [],
          output_style: 'default',
          available_output_styles: ['default'],
          models: [],
          account: {},
        };
      },
      close: () => {
        child?.kill('SIGTERM');
      },
    };
  };
  return { query, seenOptions };
}

type ExitListener = (code: number | null, signal: NodeJS.Signals | null) => void;
type ErrorListener = (error: Error) => void;

function listen(
  register: (event: 'exit' | 'error', listener: ExitListener | ErrorListener) => void,
) {
  function registered(event: 'exit', listener: ExitListener): void;
  function registered(event: 'error', listener: ErrorListener): void;
  function registered(
    event: 'exit' | 'error',
    listener: ExitListener | ErrorListener,
  ): void {
    register(event, listener);
  }
  return registered;
}

function fakeCustomSpawnedProcess(pid: number): SpawnedProcess & { killed: boolean } {
  const events = new EventEmitter();
  let killed = false;
  const stdin = new Writable({
    write(_chunk, _enc, cb) {
      cb();
    },
  });
  const stdout = new Readable({
    read() {
      // Idle fake stream.
    },
  });
  const proc: SpawnedProcess & { killed: boolean } = {
    stdin,
    stdout,
    get killed() {
      return killed;
    },
    set killed(v: boolean) {
      killed = v;
    },
    exitCode: null,
    signalCode: null,
    kill() {
      killed = true;
      events.emit('exit', 0, null);
      return true;
    },
    on: listen((event, listener) => events.on(event, listener)),
    once: listen((event, listener) => events.once(event, listener)),
    off: listen((event, listener) => events.off(event, listener)),
  };
  Object.defineProperty(proc, 'pid', { value: pid, enumerable: true });
  return proc;
}

describe('Claude SDK probeCapabilities settings delivery and child exit tracking', () => {
  test('probeCapabilities passes settingsDelivery argv with disableAllHooks and emits no CLAUDE_SDK_SETTINGS_ARGV_DEPRECATED on real SDK (with negative control)', () =>
    inScratch('sdk-probe-settings-delivery', async (root) => {
      // 1. Positive control in a fresh process: real SDK query invoked through probeCapabilities emits zero deprecation warnings.
      const positiveScript = join(root, 'positive-probe.ts');
      writeFileSync(
        positiveScript,
        `
        import { query as realQuery } from ${JSON.stringify(fileURLToPath(import.meta.resolve('@anthropic-ai/claude-agent-sdk')))};
        import { createClaudeSdkDriver } from ${JSON.stringify(CLAUDE_SDK_ENTRY)};

        const warnings: Array<{ name: string; code: unknown }> = [];
        process.on('warning', (warning) => {
          const code: unknown = Reflect.get(warning, 'code');
          warnings.push({ name: warning.name, code });
        });

        const driver = createClaudeSdkDriver({
          query: realQuery,
          sdkVersion: '0.3.346',
          ambient: { PATH: process.env.PATH, HOME: ${JSON.stringify(root)} },
          pathToClaudeCodeExecutable: '/nonexistent/claude-probe-positive',
        });
        try {
          await driver.probeCapabilities({
            profile: { profileId: 'p', engine: 'claude-sdk', home: ${JSON.stringify(join(root, 'home'))} },
            cwd: ${JSON.stringify(root)},
            timeoutMs: 2_000,
          });
        } catch {
          // Expected: the synthetic executable path does not exist; option validation & warning emission already ran.
        }
        await new Promise((r) => setTimeout(r, 30));
        process.stdout.write(JSON.stringify({ warnings }));
        `,
      );
      const positive = await runTrackedBun(positiveScript, CORE_ROOT);
      expect(positive.exitCode).toBe(0);
      const positivePayload: { warnings: Array<{ name: string; code: unknown }> } =
        JSON.parse(positive.stdout);
      expect(
        positivePayload.warnings.filter(
          (w) => w.code === 'CLAUDE_SDK_SETTINGS_ARGV_DEPRECATED',
        ),
      ).toEqual([]);
      expect(positive.stderr).not.toContain('CLAUDE_SDK_SETTINGS_ARGV_DEPRECATED');

      // 2. Negative control in a fresh process: omitting settingsDelivery with inline settings + custom executable DOES emit CLAUDE_SDK_SETTINGS_ARGV_DEPRECATED on SDK >= 0.3.346.
      const negativeScript = join(root, 'negative-probe.ts');
      writeFileSync(
        negativeScript,
        `
        import { query as realQuery } from ${JSON.stringify(fileURLToPath(import.meta.resolve('@anthropic-ai/claude-agent-sdk')))};

        const warnings: Array<{ name: string; code: unknown }> = [];
        process.on('warning', (warning) => {
          const code: unknown = Reflect.get(warning, 'code');
          warnings.push({ name: warning.name, code });
        });

        async function* neverPrompt() {
          await new Promise<never>(() => undefined);
        }
        const abortController = new AbortController();
        const q = realQuery({
          prompt: neverPrompt(),
          options: {
            cwd: ${JSON.stringify(root)},
            abortController,
            settings: { disableAllHooks: true },
            pathToClaudeCodeExecutable: '/nonexistent/claude-probe-negative',
          },
        });
        try {
          await q.initializationResult();
        } catch {
          // Expected startup failure after synchronous option evaluation.
        } finally {
          abortController.abort();
          q.close();
        }
        await new Promise((r) => setTimeout(r, 30));
        process.stdout.write(JSON.stringify({ warnings }));
        `,
      );
      const negative = await runTrackedBun(negativeScript, CORE_ROOT);
      expect(negative.exitCode).toBe(0);
      const negativePayload: { warnings: Array<{ name: string; code: unknown }> } =
        JSON.parse(negative.stdout);
      expect(
        negativePayload.warnings.some(
          (w) => w.code === 'CLAUDE_SDK_SETTINGS_ARGV_DEPRECATED',
        ),
      ).toBe(true);

      // 3. Direct options inspection confirms settings + settingsDelivery on probeCapabilities.
      const seenOptions: Array<Options | undefined> = [];
      const inspectedDriver = createClaudeSdkDriver({
        sdkVersion: '0.3.346',
        ambient: { PATH: process.env.PATH, HOME: root },
        query: ({ options }) => {
          seenOptions.push(options);
          async function* empty(): AsyncGenerator<unknown> {
            // Synthetic probe query yields no messages.
          }
          const records = empty();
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
            close: () => undefined,
          };
        },
      });
      await inspectedDriver.probeCapabilities({
        profile: { profileId: 'p', engine: 'claude-sdk', home: join(root, 'home') },
        cwd: root,
      });
      expect(seenOptions[0]).toMatchObject({
        settings: { disableAllHooks: true },
        settingsDelivery: 'argv',
      });
      expect(typeof seenOptions[0]?.spawnClaudeCodeProcess).toBe('function');
    }));

  test('probeCapabilities without wrapCommand or onProviderPid tracks child exit in probeExits, awaits SIGTERM-trapping exit in finally, never fires onProviderPid, and preserves open() and custom spawner boundaries', () =>
    inScratch('sdk-probe-child-exit-tracking', async (root) => {
      const profile = {
        profileId: 'p',
        engine: 'claude-sdk' as const,
        home: join(root, 'home'),
      };

      // 1. Positive control A: neither wrapCommand nor onProviderPid is configured.
      const pidFileBare = join(root, 'probe-bare.pid');
      trackPidFile(pidFileBare);
      const bare = createSpawningProbeQuery(pidFileBare, 200, root);
      const bareDriver = createClaudeSdkDriver({
        query: bare.query,
        sdkVersion: '0.3.346',
        ambient: { PATH: process.env.PATH, HOME: root },
      });

      const startedBareAt = Date.now();
      await bareDriver.probeCapabilities({ profile, cwd: root });
      const elapsedBareMs = Date.now() - startedBareAt;
      const barePid = pidIn(pidFileBare);
      expect(barePid).toBeDefined();
      expect(typeof bare.seenOptions[0]?.spawnClaudeCodeProcess).toBe('function');
      // Default `streamNativeCommand` group stop grace is 100 ms (`DEFAULT_GROUP_STOP.graceMs`);
      // with the fast native C11 owner-loss guard (~10-20 ms startup), awaiting the full grace
      // and SIGKILL settlement completes in ~115-145 ms instead of returning immediately.
      expect(elapsedBareMs).toBeGreaterThanOrEqual(90);
      // Immediately upon probeCapabilities() resolving, the SIGTERM-trapping child must already be gone.
      expect(await probeLiveness(barePid ?? -1)).toBe('gone');

      // 2. Positive control B: onProviderPid IS configured (without wrapCommand); probe must still own child exit without invoking onProviderPid.
      const pidFileWithCallback = join(root, 'probe-with-pid-cb.pid');
      trackPidFile(pidFileWithCallback);
      const observedPids: number[] = [];
      const withCallback = createSpawningProbeQuery(pidFileWithCallback, 200, root);
      const callbackDriver = createClaudeSdkDriver({
        query: withCallback.query,
        sdkVersion: '0.3.346',
        ambient: { PATH: process.env.PATH, HOME: root },
        onProviderPid: (pid) => observedPids.push(pid),
      });

      await callbackDriver.probeCapabilities({ profile, cwd: root });
      const callbackPid = pidIn(pidFileWithCallback);
      expect(callbackPid).toBeDefined();
      expect(observedPids).toEqual([]);
      expect(typeof withCallback.seenOptions[0]?.spawnClaudeCodeProcess).toBe('function');
      expect(await probeLiveness(callbackPid ?? -1)).toBe('gone');

      // 3. Boundary / negative control A: custom host spawnClaudeCodeProcess is honored (not replaced) and onProviderPid still stays silent.
      let customSpawns = 0;
      const customObservedPids: number[] = [];
      const customProc = fakeCustomSpawnedProcess(818181);
      const customDriver = createClaudeSdkDriver({
        sdkVersion: '0.3.346',
        ambient: { PATH: process.env.PATH, HOME: root },
        onProviderPid: (pid) => customObservedPids.push(pid),
        spawnClaudeCodeProcess: () => {
          customSpawns += 1;
          return customProc;
        },
        query: ({ options }) => {
          const proc = options?.spawnClaudeCodeProcess?.({
            command: process.execPath,
            args: ['-e', 'process.exit(0)'],
            cwd: root,
            env: options.env ?? {},
            signal: options.abortController?.signal ?? new AbortController().signal,
          });
          async function* empty(): AsyncGenerator<unknown> {
            // Synthetic probe query yields no messages.
          }
          const records = empty();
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
              proc?.kill('SIGTERM');
            },
          };
        },
      });
      await customDriver.probeCapabilities({ profile, cwd: root });
      expect(customSpawns).toBe(1);
      expect(customProc.killed).toBe(true);
      expect(customObservedPids).toEqual([]);

      // 4. Boundary / negative control B: open() without onProviderPid, wrapCommand, or spawnClaudeCodeProcess still leaves spawnClaudeCodeProcess unset.
      const openSeenOptions: Array<Options | undefined> = [];
      const plainDriver = createClaudeSdkDriver({
        sdkVersion: '0.3.346',
        ambient: { PATH: process.env.PATH, HOME: root },
        query: ({ prompt, options }) => {
          openSeenOptions.push(options);
          async function* run(): AsyncGenerator<unknown> {
            for await (const msg of prompt) {
              yield {
                type: 'result',
                subtype: 'success',
                is_error: false,
                result: 'ok',
                uuid: msg.uuid,
              };
            }
          }
          const records = run();
          return {
            [Symbol.asyncIterator]: () => records,
            interrupt: async () => undefined,
          };
        },
      });
      const session = await plainDriver.open({ profile, cwd: root });
      try {
        const turn = await session.startTurn({
          turnId: 't-open-boundary',
          clientId: crypto.randomUUID(),
          input: [{ type: 'text', text: 'hi' }],
        });
        for await (const _delta of turn.deltas) {
          // Drain turn.
        }
        expect(openSeenOptions[0]?.spawnClaudeCodeProcess).toBeUndefined();
      } finally {
        await session.close();
      }
    }));

  test('SIGKILL of a host running probeCapabilities without wrapCommand or onProviderPid terminates the owned probe child group', () =>
    inScratch('sdk-probe-owner-loss', async (root) => {
      const pidFile = join(root, 'probe-engine.pid');
      const readyFile = join(root, 'host-ready');
      trackPidFile(pidFile);

      const hostScript = join(root, 'probe-host.ts');
      writeFileSync(
        hostScript,
        `
        import { existsSync, writeFileSync } from 'node:fs';
        import { createClaudeSdkDriver } from ${JSON.stringify(CLAUDE_SDK_ENTRY)};

        const engine = \`require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);\`;
        const driver = createClaudeSdkDriver({
          sdkVersion: '0.3.346',
          ambient: { PATH: process.env.PATH, HOME: ${JSON.stringify(root)} },
          query: ({ prompt, options }) => {
            const child = options?.spawnClaudeCodeProcess?.({
              command: process.execPath,
              args: ['-e', engine],
              cwd: ${JSON.stringify(root)},
              env: options.env ?? {},
              signal: options.abortController?.signal ?? new AbortController().signal,
            });
            async function* run() {
              for await (const _msg of prompt) {}
            }
            const records = run();
            return {
              [Symbol.asyncIterator]: () => records,
              interrupt: async () => undefined,
              initializationResult: async () => {
                while (!existsSync(${JSON.stringify(pidFile)})) {
                  await new Promise((r) => setTimeout(r, 10));
                }
                writeFileSync(${JSON.stringify(readyFile)}, '1');
                return await new Promise<never>(() => undefined);
              },
              close: () => {
                child?.kill('SIGTERM');
              },
            };
          },
        });
        void driver.probeCapabilities({
          profile: { profileId: 'p', engine: 'claude-sdk', home: ${JSON.stringify(join(root, 'home'))} },
          cwd: ${JSON.stringify(root)},
          timeoutMs: 60_000,
        });
        setInterval(() => {}, 1000);
        `,
      );

      const host = spawn(process.execPath, [hostScript], {
        cwd: CORE_ROOT,
        stdio: 'ignore',
      });
      trackProcess(host.pid);
      if (host.pid === undefined) throw new Error('probe host started without a pid');

      await until(() => existsSync(readyFile), 'probe host ready', 15_000);
      const childPid = await observe(() => pidIn(pidFile), 'probe engine pid', 15_000);
      expect(await probeLiveness(childPid)).toBe('alive');

      process.kill(host.pid, 'SIGKILL');
      await until(
        async () => (await probeLiveness(childPid)) === 'gone',
        'probe child cleanup',
      );
    }));
});
