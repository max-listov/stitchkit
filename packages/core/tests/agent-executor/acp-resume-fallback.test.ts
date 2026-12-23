/**
 * ACP `session/resume` fallback to `session/load`:
 * - Falls back on server-side JSON-RPC refusal when `sessionCapabilities.load` or top-level
 *   `agentCapabilities.loadSession: true` is declared, forwarding identical parameters.
 * - Isolates historical replay notifications and resets partial state accumulated before
 *   `session/resume` failed.
 * - Does not fall back when `load` is absent or explicitly `false`, on local timeout
 *   (`JSON_RPC_LOCAL_TIMEOUT`), or after caller abort; preserves `JsonRpcError` and `cause`
 *   when both `session/resume` and fallback `session/load` fail.
 */
import { describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { classifyAcpRpcRefusal } from '../../src/agent-executor/acp/v1-map';
import {
  JSON_RPC_LOCAL_TIMEOUT,
  JsonRpcError,
} from '../../src/agent-executor/json-rpc-peer';
import {
  type AcpUpdateEvent,
  createAcpDriver,
} from '../../src/entrypoints/agent-executor/acp';
import {
  ambientIn,
  drain,
  inScratch,
  readJsonLines,
  trackedPidFile,
} from '../support/engine-driver-harness';
import { reapAfterEachTest } from '../support/process-reaper';

reapAfterEachTest();

const SESSION_ID = '00000000-0000-4000-8000-000000000001';
const RESUME_ERROR_MESSAGE = `Failed to read session ${SESSION_ID}; retry, or load it with session/load`;

const RecordedMethodSchema = z.looseObject({
  method: z.string(),
  params: z.record(z.string(), z.unknown()).optional(),
});

interface FallbackAgentConfig {
  readonly agentCapabilities: Record<string, unknown>;
  readonly resumeError?: {
    readonly code: number;
    readonly message: string;
    readonly data?: unknown;
  };
  readonly hangResume?: boolean;
  readonly hangLoad?: boolean;
  readonly emitPartialBeforeResumeError?: boolean;
  readonly loadError?: {
    readonly code: number;
    readonly message: string;
    readonly data?: unknown;
  };
  readonly emitMalformedJsonOnLoad?: boolean;
  readonly emitReplayOnLoad?: boolean;
  readonly emitConfigUpdateOnLoad?: boolean;
  readonly emitInfoAndCommandsOnLoad?: boolean;
  readonly loadResultConfigOptions?: boolean;
  readonly loadResultMeta?: Record<string, unknown>;
}

async function writeFallbackAcpAgent(
  root: string,
  name: string,
  config: FallbackAgentConfig,
): Promise<string> {
  const scriptPath = join(root, `${name}.mjs`);
  const serialized = JSON.stringify(config);
  const source = [
    `import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';`,
    `import { dirname } from 'node:path';`,
    `import { createInterface } from 'node:readline';`,
    'if (process.env.FAKE_ENGINE_PID_FILE) {',
    '  mkdirSync(dirname(process.env.FAKE_ENGINE_PID_FILE), { recursive: true });',
    '  writeFileSync(process.env.FAKE_ENGINE_PID_FILE, String(process.pid));',
    '}',
    'const home = process.env.FAKE_ACP_HOME;',
    'if (home) mkdirSync(home, { recursive: true });',
    'const record = (value) => {',
    `  if (home) appendFileSync(home + '/methods.jsonl', JSON.stringify(value) + '\\n');`,
    '};',
    `const write = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\\n');`,
    `const cfg = ${serialized};`,
    'for await (const line of createInterface({ input: process.stdin })) {',
    '  const msg = JSON.parse(line);',
    '  if (msg.method !== undefined) {',
    '    record({ method: msg.method, params: msg.params });',
    '  }',
    '  if (msg.id === undefined) continue;',
    `  if (msg.method === 'initialize') {`,
    '    write({',
    '      id: msg.id,',
    '      result: {',
    '        protocolVersion: 1,',
    '        agentCapabilities: cfg.agentCapabilities,',
    `        agentInfo: { name: 'fallback-agent', version: '1.0.0' },`,
    '      },',
    '    });',
    `  } else if (msg.method === 'session/resume') {`,
    '    if (cfg.hangResume) continue;',
    '    if (cfg.emitPartialBeforeResumeError) {',
    '      write({',
    `        method: 'session/update',`,
    '        params: {',
    '          sessionId: msg.params.sessionId,',
    '          update: {',
    `            sessionUpdate: 'config_option_update',`,
    '            configOptions: [',
    `              { id: 'model', category: 'model', currentValue: 'stale-model', options: [{ value: 'stale-model' }] },`,
    '            ],',
    '          },',
    '        },',
    '      });',
    '      write({',
    `        method: 'session/update',`,
    '        params: {',
    '          sessionId: msg.params.sessionId,',
    `          update: { sessionUpdate: 'session_info_update', title: 'Stale Resume Title' },`,
    '        },',
    '      });',
    '      write({',
    `        method: 'session/update',`,
    '        params: {',
    '          sessionId: msg.params.sessionId,',
    '          update: {',
    `            sessionUpdate: 'available_commands_update',`,
    `            availableCommands: [{ name: 'stale-cmd' }],`,
    '          },',
    '        },',
    '      });',
    '    }',
    '    if (cfg.resumeError) {',
    '      write({ id: msg.id, error: cfg.resumeError });',
    '    } else {',
    '      write({ id: msg.id, result: {} });',
    '    }',
    `  } else if (msg.method === 'session/load') {`,
    '    if (cfg.hangLoad) continue;',
    '    if (cfg.emitMalformedJsonOnLoad) {',
    `      process.stdout.write('{"jsonrpc":\\n');`,
    '      continue;',
    '    }',
    '    if (cfg.loadError) {',
    '      write({ id: msg.id, error: cfg.loadError });',
    '      continue;',
    '    }',
    '    if (cfg.emitReplayOnLoad) {',
    '      write({',
    `        method: 'session/update',`,
    '        params: {',
    '          sessionId: msg.params.sessionId,',
    '          update: {',
    `            sessionUpdate: 'user_message_chunk',`,
    `            content: { type: 'text', text: 'historical user prompt' },`,
    '          },',
    '        },',
    '      });',
    '      write({',
    `        method: 'session/update',`,
    '        params: {',
    '          sessionId: msg.params.sessionId,',
    '          update: {',
    `            sessionUpdate: 'agent_message_chunk',`,
    `            content: { type: 'text', text: 'historical assistant reply' },`,
    '          },',
    '        },',
    '      });',
    '      write({',
    `        method: 'session/update',`,
    '        params: {',
    '          sessionId: msg.params.sessionId,',
    '          update: {',
    `            sessionUpdate: 'tool_call',`,
    `            toolCallId: 'hist-tc-1',`,
    `            title: 'HistoricalRead',`,
    `            status: 'in_progress',`,
    `            rawInput: { path: 'old.txt' },`,
    '          },',
    '        },',
    '      });',
    '      write({',
    `        method: 'session/update',`,
    '        params: {',
    '          sessionId: msg.params.sessionId,',
    '          update: {',
    `            sessionUpdate: 'tool_call_update',`,
    `            toolCallId: 'hist-tc-1',`,
    `            status: 'completed',`,
    '            rawOutput: { old: true },',
    '          },',
    '        },',
    '      });',
    '    }',
    '    if (cfg.emitInfoAndCommandsOnLoad) {',
    '      write({',
    `        method: 'session/update',`,
    '        params: {',
    '          sessionId: msg.params.sessionId,',
    `          update: { sessionUpdate: 'session_info_update', title: 'Loaded History Title' },`,
    '        },',
    '      });',
    '      write({',
    `        method: 'session/update',`,
    '        params: {',
    '          sessionId: msg.params.sessionId,',
    '          update: {',
    `            sessionUpdate: 'available_commands_update',`,
    `            availableCommands: [{ name: 'loaded-cmd' }],`,
    '          },',
    '        },',
    '      });',
    '    }',
    '    if (cfg.emitConfigUpdateOnLoad) {',
    '      write({',
    `        method: 'session/update',`,
    '        params: {',
    '          sessionId: msg.params.sessionId,',
    '          update: {',
    `            sessionUpdate: 'config_option_update',`,
    '            configOptions: [',
    `              { id: 'model', category: 'model', currentValue: 'updated-load-model', options: [{ value: 'updated-load-model' }] },`,
    '            ],',
    '          },',
    '        },',
    '      });',
    '    }',
    '    write({',
    '      id: msg.id,',
    '      result: {',
    '        ...(cfg.loadResultConfigOptions ? {',
    '          configOptions: [',
    `            { id: 'model', category: 'model', currentValue: 'fresh-load-model', options: [{ value: 'fresh-load-model' }] },`,
    '          ],',
    '        } : {}),',
    '        ...(cfg.loadResultMeta ? { _meta: cfg.loadResultMeta } : {}),',
    '      },',
    '    });',
    `  } else if (msg.method === 'session/prompt') {`,
    '    write({',
    `      method: 'session/update',`,
    '      params: {',
    '        sessionId: msg.params.sessionId,',
    '        update: {',
    `          sessionUpdate: 'agent_message_chunk',`,
    `          content: { type: 'text', text: 'live turn reply' },`,
    '        },',
    '      },',
    '    });',
    `    write({ id: msg.id, result: { stopReason: 'end_turn' } });`,
    `  } else if (msg.method === 'session/close') {`,
    '    write({ id: msg.id, result: {} });',
    '  }',
    '}',
  ].join('\n');
  await writeFile(scriptPath, source);
  return scriptPath;
}

function makeProfile(root: string, label: string) {
  const home = join(root, `home-${label}`);
  return {
    profileId: label,
    engine: 'acp' as const,
    home,
    env: {
      FAKE_ACP_HOME: home,
      FAKE_ENGINE_PID_FILE: trackedPidFile(root, label),
    },
  };
}

async function readMethods(home: string) {
  return (await readJsonLines(join(home, 'methods.jsonl'))).map((entry) =>
    RecordedMethodSchema.parse(entry),
  );
}

describe('ACP session/resume fallback to session/load', () => {
  test('falls back to session/load with identical params when session/resume fails and sessionCapabilities.load is declared', () =>
    inScratch('acp-resume-fallback-cap-load', async (root) => {
      const script = await writeFallbackAcpAgent(root, 'both-caps-agent', {
        agentCapabilities: {
          sessionCapabilities: { resume: {}, load: {}, close: {} },
        },
        resumeError: { code: -32000, message: RESUME_ERROR_MESSAGE },
        loadResultConfigOptions: true,
        loadResultMeta: { reopenedVia: 'load-fallback' },
      });
      const mcpServers = [
        {
          name: 'local-tools',
          command: 'echo',
          args: ['ok'],
          env: [{ name: 'TOOL_FLAG', value: '1' }],
        },
      ];
      const sessionMeta = { host: { trace: 'resume-fallback' } };
      const profile = makeProfile(root, 'cap-load');
      const driver = createAcpDriver({
        executable: process.execPath,
        args: [script],
        ambient: ambientIn(root),
        mcpServers,
        sessionMeta,
      });

      const session = await driver.open({
        profile,
        cwd: root,
        nativeThreadId: SESSION_ID,
      });
      try {
        expect(session.nativeThreadId).toBe(SESSION_ID);
        expect(session.sessionMeta).toEqual({ reopenedVia: 'load-fallback' });
        expect(session.configOptions).toMatchObject([
          { id: 'model', currentValue: 'fresh-load-model' },
        ]);
        const deltas = await drain(
          await session.startTurn({
            turnId: 'turn-1',
            clientId: crypto.randomUUID(),
            input: [{ type: 'text', text: 'continue' }],
          }),
        );
        expect(deltas.filter((delta) => delta.type === 'text')).toMatchObject([
          { text: 'live turn reply' },
        ]);
        expect(deltas.at(-1)).toMatchObject({ type: 'turn-end', outcome: 'completed' });
      } finally {
        await session.close();
      }

      const methods = await readMethods(profile.home);
      const resumeCall = methods.find((entry) => entry.method === 'session/resume');
      const loadCall = methods.find((entry) => entry.method === 'session/load');
      expect(resumeCall).toBeDefined();
      expect(loadCall).toBeDefined();
      const expectedParams = {
        sessionId: SESSION_ID,
        cwd: root,
        mcpServers,
        _meta: sessionMeta,
      };
      expect(resumeCall?.params).toEqual(expectedParams);
      expect(loadCall?.params).toEqual(expectedParams);
    }));

  test('falls back to session/load when agentCapabilities.loadSession is true without sessionCapabilities.load (or with null)', () =>
    inScratch('acp-resume-fallback-load-session-flag', async (root) => {
      for (const [label, sessionCapabilities] of [
        ['absent', { resume: {}, close: {} }],
        ['null', { resume: {}, load: null, close: {} }],
      ] as const) {
        const script = await writeFallbackAcpAgent(root, `load-flag-${label}`, {
          agentCapabilities: {
            loadSession: true,
            sessionCapabilities,
          },
          resumeError: { code: -32000, message: RESUME_ERROR_MESSAGE },
          loadResultConfigOptions: true,
        });
        const profile = makeProfile(root, `load-flag-${label}`);
        const driver = createAcpDriver({
          executable: process.execPath,
          args: [script],
          ambient: ambientIn(root),
        });
        const session = await driver.open({
          profile,
          cwd: root,
          nativeThreadId: SESSION_ID,
        });
        try {
          expect(session.nativeThreadId).toBe(SESSION_ID);
          expect(session.configOptions).toMatchObject([
            { id: 'model', currentValue: 'fresh-load-model' },
          ]);
        } finally {
          await session.close();
        }
        const methods = await readMethods(profile.home);
        expect(methods.map((entry) => entry.method)).toEqual([
          'initialize',
          'session/resume',
          'session/load',
          'session/close',
        ]);
      }
    }));

  test('isolates historical replay during fallback session/load and resets stale pre-fallback open state', () =>
    inScratch('acp-resume-fallback-replay-isolation', async (root) => {
      // Case A: session/resume emits stale config/title/commands before failing; fallback
      // session/load replays historical messages/tool calls, emits fresh title/commands, and
      // returns fresh configOptions in its RPC result (proving sawConfigOptionUpdate was reset).
      const scriptA = await writeFallbackAcpAgent(root, 'replay-agent-a', {
        agentCapabilities: {
          sessionCapabilities: { resume: {}, load: {}, close: {} },
        },
        emitPartialBeforeResumeError: true,
        resumeError: { code: -32000, message: RESUME_ERROR_MESSAGE },
        emitReplayOnLoad: true,
        emitInfoAndCommandsOnLoad: true,
        loadResultConfigOptions: true,
      });
      const observedUpdates: AcpUpdateEvent[] = [];
      const driverA = createAcpDriver({
        executable: process.execPath,
        args: [scriptA],
        ambient: ambientIn(root),
        onUpdate: (event) => observedUpdates.push(event),
      });
      const sessionA = await driverA.open({
        profile: makeProfile(root, 'replay-a'),
        cwd: root,
        nativeThreadId: SESSION_ID,
      });
      try {
        expect(observedUpdates).toEqual([]);
        expect(sessionA.title).toBe('Loaded History Title');
        expect(sessionA.commands).toEqual(['loaded-cmd']);
        expect(sessionA.configOptions).toMatchObject([
          { id: 'model', currentValue: 'fresh-load-model' },
        ]);

        const deltas = await drain(
          await sessionA.startTurn({
            turnId: 'turn-live',
            clientId: crypto.randomUUID(),
            input: [{ type: 'text', text: 'next prompt' }],
          }),
        );
        expect(deltas.filter((delta) => delta.type === 'text')).toMatchObject([
          { text: 'live turn reply' },
        ]);
        expect(deltas.some((delta) => delta.type === 'tool-call')).toBe(false);
        expect(deltas.some((delta) => delta.type === 'tool-result')).toBe(false);
        expect(deltas.at(-1)).toMatchObject({ type: 'turn-end', outcome: 'completed' });
        expect(observedUpdates).toHaveLength(1);
        expect(observedUpdates[0]).toMatchObject({
          duringActiveTurn: true,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'live turn reply' },
          },
        });
      } finally {
        await sessionA.close();
      }

      // Case B: session/resume emits stale title/commands/config before failing; fallback
      // session/load emits only a fresh config_option_update (no title/commands) -> stale title
      // and commands must stay cleared rather than surviving from the failed resume attempt.
      const scriptB = await writeFallbackAcpAgent(root, 'replay-agent-b', {
        agentCapabilities: {
          sessionCapabilities: { resume: {}, load: {}, close: {} },
        },
        emitPartialBeforeResumeError: true,
        resumeError: { code: -32000, message: RESUME_ERROR_MESSAGE },
        emitReplayOnLoad: true,
        emitConfigUpdateOnLoad: true,
      });
      const observedUpdatesB: AcpUpdateEvent[] = [];
      const driverB = createAcpDriver({
        executable: process.execPath,
        args: [scriptB],
        ambient: ambientIn(root),
        onUpdate: (event) => observedUpdatesB.push(event),
      });
      const sessionB = await driverB.open({
        profile: makeProfile(root, 'replay-b'),
        cwd: root,
        nativeThreadId: SESSION_ID,
      });
      try {
        expect(observedUpdatesB).toEqual([]);
        expect(sessionB.title).toBeUndefined();
        expect(sessionB.commands).toEqual([]);
        expect(sessionB.configOptions).toMatchObject([
          { id: 'model', currentValue: 'updated-load-model' },
        ]);
      } finally {
        await sessionB.close();
      }
    }));

  test('does not fall back when load capability is absent or explicitly false (even if loadSession is true)', () =>
    inScratch('acp-resume-no-load-cap', async (root) => {
      for (const [label, agentCapabilities] of [
        ['absent', { sessionCapabilities: { resume: {}, close: {} } }],
        [
          'explicit-false',
          {
            loadSession: true,
            sessionCapabilities: { resume: {}, load: false, close: {} },
          },
        ],
      ] as const) {
        const script = await writeFallbackAcpAgent(root, `no-load-${label}`, {
          agentCapabilities,
          resumeError: { code: -32000, message: RESUME_ERROR_MESSAGE },
        });
        const profile = makeProfile(root, `no-load-${label}`);
        const driver = createAcpDriver({
          executable: process.execPath,
          args: [script],
          ambient: ambientIn(root),
        });
        const failure = await driver
          .open({ profile, cwd: root, nativeThreadId: SESSION_ID })
          .catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(JsonRpcError);
        if (failure instanceof JsonRpcError) {
          expect(failure.code).toBe(-32000);
          expect(failure.message).toBe(RESUME_ERROR_MESSAGE);
        }
        const methods = await readMethods(profile.home);
        expect(methods.map((entry) => entry.method)).toEqual([
          'initialize',
          'session/resume',
        ]);
      }
    }));

  test('does not fall back on local JSON-RPC timeout during session/resume', () =>
    inScratch('acp-resume-local-timeout', async (root) => {
      const script = await writeFallbackAcpAgent(root, 'timeout-resume-agent', {
        agentCapabilities: {
          sessionCapabilities: { resume: {}, load: {}, close: {} },
        },
        hangResume: true,
      });
      const profile = makeProfile(root, 'timeout-resume');
      const driver = createAcpDriver({
        executable: process.execPath,
        args: [script],
        ambient: ambientIn(root),
        requestTimeoutMs: 600,
      });
      const failure = await driver
        .open({ profile, cwd: root, nativeThreadId: SESSION_ID })
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(JsonRpcError);
      if (failure instanceof JsonRpcError) {
        expect(failure.code).toBe(JSON_RPC_LOCAL_TIMEOUT);
        expect(failure.message).toContain('session/resume');
      }
      const methods = await readMethods(profile.home);
      expect(methods.map((entry) => entry.method)).toEqual([
        'initialize',
        'session/resume',
      ]);
    }));

  test('when both session/resume and fallback session/load fail, throws JsonRpcError naming both and preserving cause and refusal classification', () =>
    inScratch('acp-resume-both-fail', async (root) => {
      const script = await writeFallbackAcpAgent(root, 'both-fail-agent', {
        agentCapabilities: {
          sessionCapabilities: { resume: {}, load: {}, close: {} },
        },
        resumeError: { code: -32000, message: RESUME_ERROR_MESSAGE },
        loadError: {
          code: -32603,
          message: 'RATE_LIMIT_EXCEEDED',
          data: { retryAfterMs: 5_000 },
        },
      });
      const profile = makeProfile(root, 'both-fail');
      const driver = createAcpDriver({
        executable: process.execPath,
        args: [script],
        ambient: ambientIn(root),
      });
      const failure = await driver
        .open({ profile, cwd: root, nativeThreadId: SESSION_ID })
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(JsonRpcError);
      if (failure instanceof JsonRpcError) {
        expect(failure.code).toBe(-32603);
        expect(failure.data).toEqual({ retryAfterMs: 5_000 });
        expect(failure.message).toContain(RESUME_ERROR_MESSAGE);
        expect(failure.message).toContain('RATE_LIMIT_EXCEEDED');
        expect(failure.message).toBe(
          `ACP session/resume failed (${RESUME_ERROR_MESSAGE}) and fallback session/load also failed (RATE_LIMIT_EXCEEDED)`,
        );
        expect(failure.cause).toBeInstanceOf(JsonRpcError);
        if (failure.cause instanceof JsonRpcError) {
          expect(failure.cause.code).toBe(-32603);
          expect(failure.cause.message).toBe('RATE_LIMIT_EXCEEDED');
          expect(failure.cause.data).toEqual({ retryAfterMs: 5_000 });
        }
        expect(classifyAcpRpcRefusal(failure)).toBe('rateLimited');
      }
      const methods = await readMethods(profile.home);
      expect(methods.map((entry) => entry.method)).toEqual([
        'initialize',
        'session/resume',
        'session/load',
      ]);
    }));

  test('abort during fallback session/load propagates the abort reason directly rather than wrapping it', () =>
    inScratch('acp-resume-abort-on-load', async (root) => {
      const script = await writeFallbackAcpAgent(root, 'abort-load-agent', {
        agentCapabilities: {
          sessionCapabilities: { resume: {}, load: {}, close: {} },
        },
        resumeError: { code: -32000, message: RESUME_ERROR_MESSAGE },
        hangLoad: true,
      });
      const profile = makeProfile(root, 'abort-load');
      const driver = createAcpDriver({
        executable: process.execPath,
        args: [script],
        ambient: ambientIn(root),
      });
      const controller = new AbortController();
      const abortErr = new Error('caller-cancelled-during-fallback');
      setTimeout(() => controller.abort(abortErr), 250);
      const failure = await driver
        .open({
          profile,
          cwd: root,
          nativeThreadId: SESSION_ID,
          signal: controller.signal,
        })
        .catch((error: unknown) => error);
      expect(failure).toBe(abortErr);
    }));

  test('non-JsonRpcError during fallback session/load propagates untouched and JsonRpcError preserves options.cause', () =>
    inScratch('acp-resume-non-rpc-load-error', async (root) => {
      const inner = new JsonRpcError(-32000, 'inner');
      const outer = new JsonRpcError(-32603, 'outer', { detail: true }, { cause: inner });
      expect(outer).toBeInstanceOf(JsonRpcError);
      expect(outer.code).toBe(-32603);
      expect(outer.data).toEqual({ detail: true });
      expect(outer.cause).toBe(inner);

      const script = await writeFallbackAcpAgent(root, 'malformed-load-agent', {
        agentCapabilities: {
          sessionCapabilities: { resume: {}, load: {}, close: {} },
        },
        resumeError: { code: -32000, message: RESUME_ERROR_MESSAGE },
        emitMalformedJsonOnLoad: true,
      });
      const profile = makeProfile(root, 'malformed-load');
      const driver = createAcpDriver({
        executable: process.execPath,
        args: [script],
        ambient: ambientIn(root),
      });
      const failure = await driver
        .open({ profile, cwd: root, nativeThreadId: SESSION_ID })
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(SyntaxError);
    }));
});
