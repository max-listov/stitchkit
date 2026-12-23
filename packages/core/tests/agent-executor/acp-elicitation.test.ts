/**
 * ACP v1 elicitation (`elicitation/create` and `elicitation/complete`): capability negotiation,
 * fail-closed option validation, form-field projection (`q1..q10` numeric ordering + `_other`
 * folding), active/external/request-scoped routing, URL mode, cancellation/liveness, and `-32601`
 * vs `-32602` protocol errors.
 */

import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { createAcpHandlers } from '../../src/agent-executor/acp/v1-handlers';
import { newAcpTurn } from '../../src/agent-executor/acp/v1-turn';
import { createJsonRpcPeer, JsonRpcError } from '../../src/agent-executor/json-rpc-peer';
import {
  type ExecutorDelta,
  ExecutorDeltaSchema,
} from '../../src/agent-executor/vocabulary';
import {
  AcpElicitationAnswerSchema,
  AcpElicitationCapabilitiesSchema,
  type AcpElicitationCompleteEvent,
  type AcpElicitationRequestEvent,
  AcpElicitationRequestSchema,
  createAcpDriver,
  projectAcpElicitationFormFields,
} from '../../src/entrypoints/agent-executor/acp';
import {
  ambientIn,
  drain,
  inScratch,
  promiseJobsRan,
  readJsonLines,
  trackedPidFile,
} from '../support/engine-driver-harness';
import { reapAfterEachTest } from '../support/process-reaper';

reapAfterEachTest();

const RecordedLineSchema = z.looseObject({
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string().optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z.looseObject({ code: z.number(), message: z.string() }).optional(),
});

async function writeElicitAgent(
  root: string,
  name: string,
  body: string,
): Promise<string> {
  const scriptPath = join(root, `${name}.mjs`);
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
    'const record = (file, value) => {',
    `  if (home) appendFileSync(home + '/' + file, JSON.stringify(value) + '\\n');`,
    '};',
    `const write = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\\n');`,
    body,
  ].join('\n');
  await writeFile(scriptPath, source);
  return scriptPath;
}

function profileIn(root: string, label: string) {
  const home = join(root, `home-${label}`);
  return {
    profileId: label,
    engine: 'acp' as const,
    home,
    env: { FAKE_ACP_HOME: home, FAKE_ENGINE_PID_FILE: trackedPidFile(root, label) },
  };
}

async function waitForFileLine(
  path: string,
  predicate: (line: Record<string, unknown>) => boolean,
) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (existsSync(path)) {
      const entries = (await readJsonLines(path)).map((row) =>
        RecordedLineSchema.parse(row),
      );
      if (entries.some((entry) => predicate(entry))) return entries;
    }
    await Bun.sleep(10);
  }
  throw new Error(`Timed out waiting for line in ${path}`);
}

describe('ACP elicitation option validation and capability advertisement', () => {
  test('rejects empty elicitation {} and mismatched elicitation hooks fail-closed before spawn', () =>
    inScratch('acp-elicit-bad-opts', async (root) => {
      const profile = profileIn(root, 'bad-opts');
      const base = {
        executable: '/nonexistent/must-not-spawn',
        ambient: ambientIn(root),
      };
      expect(() => createAcpDriver({ ...base, elicitation: {} })).toThrow(TypeError);
      expect(() =>
        createAcpDriver({ ...base, elicitation: JSON.parse('{"form":true,"extra":1}') }),
      ).toThrow();
      expect(() =>
        createAcpDriver({ ...base, onElicitationRequest: () => undefined }),
      ).toThrow(TypeError);
      expect(() =>
        createAcpDriver({
          ...base,
          elicitation: { form: false, url: false },
          onElicitationRequest: () => undefined,
        }),
      ).toThrow(TypeError);
      expect(() =>
        createAcpDriver({
          ...base,
          elicitation: { form: true },
          elicitationRequestDelivery: 'all',
        }),
      ).toThrow(TypeError);
      expect(() =>
        createAcpDriver({
          ...base,
          elicitation: { form: true },
          elicitationRequestDelivery: JSON.parse('"bogus"'),
        }),
      ).toThrow(TypeError);
      expect(() =>
        createAcpDriver({
          ...base,
          elicitation: { form: true },
          onElicitationComplete: () => undefined,
        }),
      ).toThrow(TypeError);
      expect(() =>
        createAcpDriver({ ...base, onElicitationComplete: () => undefined }),
      ).toThrow(TypeError);

      // Explicit disabled flags are accepted and advertise nothing.
      const disabled = createAcpDriver({
        ...base,
        elicitation: { form: false, url: false },
      });
      expect(disabled.capabilities.backgroundWorkOutlivesTurn).toBe(false);
      expect(
        createAcpDriver({
          ...base,
          elicitation: { form: true },
          onElicitationRequest: () => undefined,
        }).capabilities.backgroundWorkOutlivesTurn,
      ).toBe(true);
      expect(
        createAcpDriver({
          ...base,
          elicitation: { url: true },
          onElicitationComplete: () => undefined,
        }).capabilities.backgroundWorkOutlivesTurn,
      ).toBe(true);
      expect(existsSync(profile.env.FAKE_ENGINE_PID_FILE)).toBe(false);
      expect(
        AcpElicitationCapabilitiesSchema.safeParse({ form: true, url: false }).success,
      ).toBe(true);
    }));

  test('advertises clientCapabilities.elicitation on open() and omits it on non-inference probes', () =>
    inScratch('acp-elicit-caps', async (root) => {
      const script = await writeElicitAgent(
        root,
        'caps-agent',
        `
        for await (const line of createInterface({ input: process.stdin })) {
          const msg = JSON.parse(line);
          record('calls.jsonl', { method: msg.method, params: msg.params });
          if (msg.method === 'initialize') {
            write({
              id: msg.id,
              result: {
                protocolVersion: 1,
                agentCapabilities: { sessionCapabilities: { close: {} } },
                agentInfo: { name: 'caps', version: '1.0.0' },
              },
            });
          } else if (msg.method === 'session/new') {
            write({ id: msg.id, result: { sessionId: 's-caps' } });
          } else if (msg.method === 'session/close') {
            write({ id: msg.id, result: {} });
          }
        }
        `,
      );
      const profile = profileIn(root, 'caps');
      const driver = createAcpDriver({
        executable: process.execPath,
        args: [script],
        ambient: ambientIn(root),
        elicitation: { form: true, url: true },
      });
      await driver.probeCapabilities({ profile, cwd: root });
      const session = await driver.open({ profile, cwd: root });
      await session.close();

      const calls = (await readJsonLines(join(profile.home, 'calls.jsonl'))).map((row) =>
        RecordedLineSchema.parse(row),
      );
      const initCalls = calls.filter((call) => call.method === 'initialize');
      expect(initCalls).toHaveLength(2);
      // Probe initialize omits elicitation completely.
      expect(initCalls[0]?.params).toEqual({
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
      });
      // Interactive open advertises explicit `{}` per enabled mode.
      expect(initCalls[1]?.params).toEqual({
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          elicitation: { form: {}, url: {} },
        },
      });
    }));
});

describe('ACP elicitation/create active-turn form, URL mode, and protocol error codes', () => {
  test('projects numbered form fields with _other folding, validates answers fail-closed, and responds via session.respond and turn.respond', () =>
    inScratch('acp-elicit-form', async (root) => {
      const script = await writeElicitAgent(
        root,
        'form-agent',
        `
        let promptId = null;
        for await (const line of createInterface({ input: process.stdin })) {
          const msg = JSON.parse(line);
          if (msg.method === undefined) {
            record('responses.jsonl', msg);
            if (msg.id === 'el-form-1') {
              write({
                id: 'el-form-2',
                method: 'elicitation/create',
                params: {
                  sessionId: 's-form',
                  mode: 'form',
                  message: 'Confirm proceed?',
                  requestedSchema: { type: 'object', properties: { ok: { type: 'boolean' } } },
                },
              });
            } else if (msg.id === 'el-form-2') {
              write({
                id: 'el-form-3',
                method: 'elicitation/create',
                params: {
                  sessionId: 's-form',
                  mode: 'form',
                  message: 'Optional note',
                  requestedSchema: { type: 'object', properties: { note: { type: 'string' } } },
                },
              });
            } else if (msg.id === 'el-form-3') {
              write({
                id: 'el-legacy',
                method: 'session/elicitation',
                params: { sessionId: 's-form', mode: 'form', message: 'legacy', requestedSchema: { type: 'object' } },
              });
            } else if (msg.id === 'el-legacy') {
              write({ id: promptId, result: { stopReason: 'end_turn' } });
            }
            continue;
          }
          if (msg.method === 'initialize') {
            write({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
          } else if (msg.method === 'session/new') {
            write({ id: msg.id, result: { sessionId: 's-form' } });
          } else if (msg.method === 'session/prompt') {
            promptId = msg.id;
            write({
              id: 'el-form-1',
              method: 'elicitation/create',
              params: {
                sessionId: 's-form',
                toolCallId: 'tc-ask-1',
                mode: 'form',
                message: 'Answer 3 questions',
                requestedSchema: {
                  type: 'object',
                  properties: {
                    q1: { type: 'string', title: 'First?', enum: ['A', 'B'] },
                    q1_other: { type: 'string', title: 'Other' },
                    q10: {
                      type: 'array',
                      title: 'Tenth?',
                      items: { type: 'string', enum: ['X', 'Y'] },
                    },
                    q10_other: { type: 'string', title: 'Other' },
                    q2: {
                      type: 'string',
                      title: 'Second?',
                      oneOf: [
                        { const: 'fast', title: 'Fast', description: 'Low latency' },
                        { const: 'safe', title: 'Safe' },
                      ],
                    },
                  },
                  required: ['q2'],
                },
                _meta: { trace: 'ask-1' },
              },
            });
          }
        }
        `,
      );
      const profile = profileIn(root, 'form');
      const session = await createAcpDriver({
        executable: process.execPath,
        args: [script],
        ambient: ambientIn(root),
        elicitation: { form: true },
      }).open({ profile, cwd: root });

      try {
        const turn = await session.startTurn({
          turnId: 't-form',
          clientId: crypto.randomUUID(),
          input: [{ type: 'text', text: 'ask' }],
        });
        const deltas: ExecutorDelta[] = [];
        for await (const delta of turn.deltas) {
          ExecutorDeltaSchema.parse(delta);
          deltas.push(delta);
          if (delta.type !== 'request') continue;
          if (delta.interactionId === 'el-form-1') {
            expect(delta.kind).toBe('input');
            expect(delta.callId).toBe('tc-ask-1');
            expect(delta.prompt).toBe('Answer 3 questions');
            expect(delta.raw).toEqual({ source: 'acp', type: 'elicitation/create' });
            expect(delta.input).toMatchObject({
              mode: 'form',
              sessionId: 's-form',
              toolCallId: 'tc-ask-1',
              _meta: { trace: 'ask-1' },
              fields: [
                {
                  id: 'q1',
                  kind: 'choice',
                  title: 'First?',
                  required: false,
                  otherFieldId: 'q1_other',
                  options: [
                    { value: 'A', label: 'A' },
                    { value: 'B', label: 'B' },
                  ],
                },
                {
                  id: 'q2',
                  kind: 'choice',
                  title: 'Second?',
                  required: true,
                  options: [
                    { value: 'fast', label: 'Fast', description: 'Low latency' },
                    { value: 'safe', label: 'Safe' },
                  ],
                },
                {
                  id: 'q10',
                  kind: 'multi-choice',
                  title: 'Tenth?',
                  required: false,
                  otherFieldId: 'q10_other',
                  options: [
                    { value: 'X', label: 'X' },
                    { value: 'Y', label: 'Y' },
                  ],
                },
              ],
            });
            // Fail-closed checks must leave pending open for a valid answer.
            await expect(
              session.respond(delta.interactionId, { kind: 'approve' }),
            ).rejects.toThrow(TypeError);
            await expect(
              session.respond(delta.interactionId, {
                kind: 'deny',
                message: 'stop',
                interrupt: true,
              }),
            ).rejects.toThrow(TypeError);
            await expect(
              session.respond(delta.interactionId, {
                kind: 'input',
                value: { action: 'accept', content: { bad: { nested: true } } },
              }),
            ).rejects.toThrow(TypeError);
            await expect(
              session.respond(delta.interactionId, {
                kind: 'input',
                value: { action: 'decline', content: { q2: 'fast' } },
              }),
            ).rejects.toThrow(TypeError);
            await session.respond(delta.interactionId, {
              kind: 'input',
              value: {
                action: 'accept',
                content: {
                  q1_other: 'Custom A',
                  q2: 'fast',
                  q10: ['X'],
                  q10_other: 'Extra',
                },
              },
            });
            // Single-shot: a second answer fails with TypeError.
            await expect(
              session.respond(delta.interactionId, {
                kind: 'input',
                value: { action: 'cancel' },
              }),
            ).rejects.toThrow(TypeError);
          } else if (delta.interactionId === 'el-form-2') {
            await turn.respond(delta.interactionId, {
              kind: 'deny',
              message: 'user declined',
            });
          } else if (delta.interactionId === 'el-form-3') {
            await turn.respond(delta.interactionId, {
              kind: 'input',
              value: { action: 'accept', content: null },
            });
          }
        }
        expect(deltas.at(-1)).toMatchObject({ type: 'turn-end', outcome: 'completed' });
        expect(
          deltas.some(
            (d) =>
              d.type === 'error' &&
              d.kind === 'unhandled' &&
              d.raw.type === 'session/elicitation',
          ),
        ).toBe(true);
        const responses = (
          await readJsonLines(join(profile.home, 'responses.jsonl'))
        ).map((r) => RecordedLineSchema.parse(r));
        expect(responses).toEqual([
          {
            jsonrpc: '2.0',
            id: 'el-form-1',
            result: {
              action: 'accept',
              content: {
                q1_other: 'Custom A',
                q2: 'fast',
                q10: ['X'],
                q10_other: 'Extra',
              },
            },
          },
          { jsonrpc: '2.0', id: 'el-form-2', result: { action: 'decline' } },
          { jsonrpc: '2.0', id: 'el-form-3', result: { action: 'accept' } },
          {
            jsonrpc: '2.0',
            id: 'el-legacy',
            error: {
              code: -32601,
              message: 'session/elicitation is not handled by this executor',
            },
          },
        ]);
      } finally {
        await session.close();
      }
    }));

  test('returns -32601 when elicitation is disabled and -32602 for unadvertised modes or invalid params', () =>
    inScratch('acp-elicit-errors', async (root) => {
      const script = await writeElicitAgent(
        root,
        'errors-agent',
        `
        let promptId = null;
        const probes = [
          { id: 'unadvertised-url', params: { sessionId: 's-e', mode: 'url', elicitationId: 'u1', url: 'https://example.invalid', message: 'auth' } },
          { id: 'missing-mode', params: { sessionId: 's-e', message: 'no mode', requestedSchema: { type: 'object' } } },
          { id: 'both-scopes', params: { sessionId: 's-e', requestId: 1, mode: 'form', message: 'both', requestedSchema: { type: 'object' } } },
          { id: 'no-scope', params: { mode: 'form', message: 'none', requestedSchema: { type: 'object' } } },
          { id: 'toolcall-on-request', params: { requestId: 2, toolCallId: 'tc-1', mode: 'form', message: 'bad', requestedSchema: { type: 'object' } } },
        ];
        let idx = 0;
        const next = () => {
          if (idx >= probes.length) {
            write({ id: promptId, result: { stopReason: 'end_turn' } });
            return;
          }
          const p = probes[idx++];
          write({ id: p.id, method: 'elicitation/create', params: p.params });
        };
        for await (const line of createInterface({ input: process.stdin })) {
          const msg = JSON.parse(line);
          if (msg.method === undefined) {
            record('responses.jsonl', msg);
            next();
            continue;
          }
          if (msg.method === 'initialize') {
            write({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
          } else if (msg.method === 'session/new') {
            write({ id: msg.id, result: { sessionId: 's-e' } });
          } else if (msg.method === 'session/prompt') {
            promptId = msg.id;
            next();
          }
        }
        `,
      );
      // 1. Disabled elicitation: -32601 + unhandled error delta.
      const disabledProfile = profileIn(root, 'disabled');
      const disabledSession = await createAcpDriver({
        executable: process.execPath,
        args: [script],
        ambient: ambientIn(root),
      }).open({ profile: disabledProfile, cwd: root });
      try {
        const deltas = await drain(
          await disabledSession.startTurn({
            turnId: 't-dis',
            clientId: crypto.randomUUID(),
            input: [{ type: 'text', text: 'go' }],
          }),
        );
        expect(deltas.some((d) => d.type === 'error' && d.kind === 'unhandled')).toBe(
          true,
        );
      } finally {
        await disabledSession.close();
      }
      const disabledResponses = (
        await readJsonLines(join(disabledProfile.home, 'responses.jsonl'))
      ).map((r) => RecordedLineSchema.parse(r));
      expect(disabledResponses.every((r) => r.error?.code === -32601)).toBe(true);

      // 2. Form-only elicitation: all 5 invalid/unadvertised probes get -32602 (never -32603).
      const formProfile = profileIn(root, 'form-only');
      const formSession = await createAcpDriver({
        executable: process.execPath,
        args: [script],
        ambient: ambientIn(root),
        elicitation: { form: true },
      }).open({ profile: formProfile, cwd: root });
      try {
        const deltas = await drain(
          await formSession.startTurn({
            turnId: 't-form-only',
            clientId: crypto.randomUUID(),
            input: [{ type: 'text', text: 'go' }],
          }),
        );
        expect(deltas.at(-1)).toMatchObject({ type: 'turn-end', outcome: 'completed' });
      } finally {
        await formSession.close();
      }
      const formResponses = (
        await readJsonLines(join(formProfile.home, 'responses.jsonl'))
      ).map((r) => RecordedLineSchema.parse(r));
      expect(formResponses).toHaveLength(5);
      expect(formResponses.every((r) => r.error?.code === -32602)).toBe(true);
    }));

  test('handles URL mode elicitation, elicitation/complete notifications, request-scoped pre-open and mid-turn requests, elicitationRequestDelivery all, and observer error isolation', () =>
    inScratch('acp-elicit-url-ext', async (root) => {
      const script = await writeElicitAgent(
        root,
        'url-ext-agent',
        `
        let openId = null;
        let promptId = null;
        for await (const line of createInterface({ input: process.stdin })) {
          const msg = JSON.parse(line);
          if (msg.method === undefined) {
            record('responses.jsonl', msg);
            if (msg.id === 'pre-open-req') {
              write({
                method: 'elicitation/complete',
                params: { elicitationId: 'oauth-pre', _meta: { stage: 'pre-open' } },
              });
              write({ id: openId, result: { sessionId: 's-url' } });
            } else if (msg.id === 'act-url') {
              write({
                method: 'elicitation/complete',
                params: { elicitationId: 'oauth-act' },
              });
              write({
                id: 'mid-turn-req-scoped',
                method: 'elicitation/create',
                params: {
                  requestId: 77,
                  mode: 'form',
                  message: 'Out-of-band config',
                  requestedSchema: { type: 'object', properties: { region: { type: 'string' } } },
                },
              });
              // Complete turn immediately while request-scoped elicitation stays open!
              write({ id: promptId, result: { stopReason: 'end_turn' } });
            } else if (msg.id === 'mid-turn-req-scoped') {
              write({
                id: 'ext-crash',
                method: 'elicitation/create',
                params: {
                  sessionId: 's-url',
                  mode: 'form',
                  message: 'Will crash observer',
                  requestedSchema: { type: 'object', properties: {} },
                },
              });
            } else if (msg.id === 'ext-crash') {
              write({
                id: 'ext-rpc-refuse',
                method: 'elicitation/create',
                params: {
                  sessionId: 's-url',
                  mode: 'form',
                  message: 'Observer refuses with JsonRpcError',
                  requestedSchema: { type: 'object', properties: {} },
                },
              });
            }
            continue;
          }
          if (msg.method === 'initialize') {
            write({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
          } else if (msg.method === 'session/new') {
            openId = msg.id;
            write({
              id: 'pre-open-req',
              method: 'elicitation/create',
              params: {
                requestId: 'init-auth',
                mode: 'url',
                elicitationId: 'oauth-pre',
                url: 'https://example.invalid/pre-open',
                message: 'Authorize before session opens',
              },
            });
          } else if (msg.method === 'session/prompt') {
            promptId = msg.id;
            write({
              id: 'act-url',
              method: 'elicitation/create',
              params: {
                sessionId: 's-url',
                mode: 'url',
                elicitationId: 'oauth-act',
                url: 'https://example.invalid/act',
                message: 'Authorize repo access',
              },
            });
          }
        }
        `,
      );

      const profile = profileIn(root, 'url-ext');
      const seenEvents: AcpElicitationRequestEvent[] = [];
      const seenCompletes: AcpElicitationCompleteEvent[] = [];
      const observerErrors: Array<{ hook: string; message: string }> = [];
      const midTurnReqReady = Promise.withResolvers<AcpElicitationRequestEvent>();

      const session = await createAcpDriver({
        executable: process.execPath,
        args: [script],
        ambient: ambientIn(root),
        elicitation: { form: true, url: true },
        elicitationRequestDelivery: 'all',
        onElicitationRequest: async (event) => {
          seenEvents.push(event);
          if (event.interactionId === 'pre-open-req') {
            expect(event.requestId).toBe('init-auth');
            expect(event.sessionId).toBeUndefined();
            // URL accept must reject form content fail-closed before answering.
            await expect(
              event.respond({
                kind: 'input',
                value: { action: 'accept', content: { secret: 'no' } },
              }),
            ).rejects.toThrow(TypeError);
            await event.respond({ kind: 'input', value: { action: 'accept' } });
          } else if (event.interactionId === 'act-url') {
            expect(event.duringActiveTurn).toBe(true);
            expect(event.delta.callId).toBe('oauth-act');
            await event.respond({ kind: 'input', value: { action: 'accept' } });
          } else if (event.interactionId === 'mid-turn-req-scoped') {
            expect(event.requestId).toBe(77);
            expect(event.duringActiveTurn).toBe(true);
            midTurnReqReady.resolve(event);
          } else if (event.interactionId === 'ext-crash') {
            throw new Error('host-observer-boom');
          } else if (event.interactionId === 'ext-rpc-refuse') {
            throw new JsonRpcError(-32005, 'observer-refused');
          }
        },
        onElicitationComplete: (event) => {
          seenCompletes.push(event);
          if (event.elicitationId === 'oauth-act') {
            throw new Error('complete-observer-boom');
          }
        },
        onObserverError: (error, hook) => {
          observerErrors.push({
            hook,
            message: error instanceof Error ? error.message : String(error),
          });
        },
      }).open({ profile, cwd: root });

      try {
        const turn = await session.startTurn({
          turnId: 't-url',
          clientId: crypto.randomUUID(),
          input: [{ type: 'text', text: 'go' }],
        });
        const deltas = await drain(turn);
        expect(deltas.at(-1)).toMatchObject({ type: 'turn-end', outcome: 'completed' });
        expect(deltas.some((d) => d.type === 'error' && d.kind === 'unhandled')).toBe(
          false,
        );

        // Request-scoped elicitation survived end_turn and can be answered via session.respond!
        const midTurnEvent = await midTurnReqReady.promise;
        await session.respond(midTurnEvent.interactionId, {
          kind: 'input',
          value: { action: 'accept', content: { region: 'eu' } },
        });

        const responses = await waitForFileLine(
          join(profile.home, 'responses.jsonl'),
          (entry) => entry.id === 'ext-rpc-refuse',
        );
        expect(responses).toEqual([
          { jsonrpc: '2.0', id: 'pre-open-req', result: { action: 'accept' } },
          { jsonrpc: '2.0', id: 'act-url', result: { action: 'accept' } },
          {
            jsonrpc: '2.0',
            id: 'mid-turn-req-scoped',
            result: { action: 'accept', content: { region: 'eu' } },
          },
          { jsonrpc: '2.0', id: 'ext-crash', result: { action: 'cancel' } },
          {
            jsonrpc: '2.0',
            id: 'ext-rpc-refuse',
            error: { code: -32005, message: 'observer-refused' },
          },
        ]);
        expect(seenCompletes).toEqual([
          {
            elicitationId: 'oauth-pre',
            duringActiveTurn: false,
            meta: { stage: 'pre-open' },
          },
          { elicitationId: 'oauth-act', duringActiveTurn: true },
        ]);
        expect(observerErrors).toEqual([
          { hook: 'onElicitationComplete', message: 'complete-observer-boom' },
          { hook: 'onElicitationRequest', message: 'host-observer-boom' },
        ]);
      } finally {
        await session.close();
      }
    }));

  test('cancels pending elicitation with { action: "cancel" } on interrupt, turn-end, and graceful close without session/close', () =>
    inScratch('acp-elicit-cancel', async (root) => {
      const script = await writeElicitAgent(
        root,
        'cancel-agent',
        `
        let promptId = null;
        let turnNum = 0;
        for await (const line of createInterface({ input: process.stdin })) {
          const msg = JSON.parse(line);
          if (msg.method === undefined) {
            record('responses.jsonl', msg);
            continue;
          }
          record('calls.jsonl', { method: msg.method, id: msg.id });
          if (msg.method === 'initialize') {
            // Deliberately no sessionCapabilities.close to test setImmediate cancel flush!
            write({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
          } else if (msg.method === 'session/new') {
            write({ id: msg.id, result: { sessionId: 's-cancel' } });
          } else if (msg.method === 'session/cancel') {
            if (promptId !== null) {
              const id = promptId;
              promptId = null;
              write({ id, result: { stopReason: 'cancelled' } });
            }
          } else if (msg.method === 'session/prompt') {
            turnNum += 1;
            promptId = msg.id;
            if (turnNum === 1) {
              // Hold both a permission and an elicitation to verify distinct cancel shapes on interrupt!
              write({
                id: 'perm-int',
                method: 'session/request_permission',
                params: {
                  sessionId: 's-cancel',
                  toolCall: { toolCallId: 'tc-int', title: 'Write' },
                  options: [{ optionId: 'a', kind: 'allow_once' }],
                },
              });
              write({
                id: 'el-int',
                method: 'elicitation/create',
                params: {
                  sessionId: 's-cancel',
                  mode: 'form',
                  message: 'Interrupted form',
                  requestedSchema: { type: 'object', properties: { x: { type: 'string' } } },
                },
              });
            } else if (turnNum === 2) {
              // End turn immediately while elicitation is still pending.
              write({
                id: 'el-turn-end',
                method: 'elicitation/create',
                params: {
                  sessionId: 's-cancel',
                  mode: 'form',
                  message: 'Dangling at turn end',
                  requestedSchema: { type: 'object', properties: {} },
                },
              });
              write({ id: promptId, result: { stopReason: 'end_turn' } });
              promptId = null;
            } else {
              // Hold elicitation until graceful session.close() (without sessionCapabilities.close).
              write({
                id: 'el-close',
                method: 'elicitation/create',
                params: {
                  sessionId: 's-cancel',
                  mode: 'form',
                  message: 'Held at close',
                  requestedSchema: { type: 'object', properties: {} },
                },
              });
            }
          }
        }
        `,
      );
      const profile = profileIn(root, 'cancel');
      const session = await createAcpDriver({
        executable: process.execPath,
        args: [script],
        ambient: ambientIn(root),
        elicitation: { form: true },
      }).open({ profile, cwd: root });

      // Turn 1: interrupt cancels permission with { outcome: { outcome: 'cancelled' } } and elicitation with { action: 'cancel' }.
      const turn1 = await session.startTurn({
        turnId: 't-1',
        clientId: crypto.randomUUID(),
        input: [{ type: 'text', text: '1' }],
      });
      const deltas1: ExecutorDelta[] = [];
      let sawBoth = 0;
      for await (const delta of turn1.deltas) {
        deltas1.push(delta);
        if (delta.type === 'request') {
          sawBoth += 1;
          if (sawBoth === 2) await turn1.interrupt();
        }
      }
      expect(deltas1.at(-1)).toMatchObject({ type: 'turn-end', outcome: 'interrupted' });
      expect(
        deltas1.filter((d) => d.type === 'request-resolved').map((d) => d.interactionId),
      ).toEqual(['perm-int', 'el-int']);

      // Turn 2: turn-end drains dangling elicitation with { action: 'cancel' } before turn-end.
      const deltas2 = await drain(
        await session.startTurn({
          turnId: 't-2',
          clientId: crypto.randomUUID(),
          input: [{ type: 'text', text: '2' }],
        }),
      );
      expect(deltas2.at(-1)).toMatchObject({ type: 'turn-end', outcome: 'completed' });
      expect(
        deltas2.some(
          (d) => d.type === 'request-resolved' && d.interactionId === 'el-turn-end',
        ),
      ).toBe(true);

      // Turn 3: graceful close() without sessionCapabilities.close flushes { action: 'cancel' }.
      const turn3 = await session.startTurn({
        turnId: 't-3',
        clientId: crypto.randomUUID(),
        input: [{ type: 'text', text: '3' }],
      });
      const iter3 = turn3.deltas[Symbol.asyncIterator]();
      const first3 = await iter3.next();
      expect(first3.done).toBe(false);
      expect(first3.value).toMatchObject({ type: 'request', interactionId: 'el-close' });
      await session.close();
      await expect(iter3.next()).rejects.toThrow(/closing/i);

      const responses = (await readJsonLines(join(profile.home, 'responses.jsonl'))).map(
        (r) => RecordedLineSchema.parse(r),
      );
      expect(responses).toContainEqual({
        jsonrpc: '2.0',
        id: 'perm-int',
        result: { outcome: { outcome: 'cancelled' } },
      });
      expect(responses).toContainEqual({
        jsonrpc: '2.0',
        id: 'el-int',
        result: { action: 'cancel' },
      });
      expect(responses).toContainEqual({
        jsonrpc: '2.0',
        id: 'el-turn-end',
        result: { action: 'cancel' },
      });
      expect(responses).toContainEqual({
        jsonrpc: '2.0',
        id: 'el-close',
        result: { action: 'cancel' },
      });
    }));

  test('handles late elicitation/create during graceful close, rejects duplicate pending ids, reports unadvertised/malformed elicitation/complete, and writes zero frames after abort', async () => {
    // 1. Direct handler liveness: graceful close answers enabled elicitation with cancel, disabled with -32601,
    // and non-graceful abort/disconnect drops silently; duplicate interactionId across turn/external fails -32603.

    const sent: string[] = [];
    let alive = true;
    let closingGracefully = false;
    const turn = newAcpTurn('t-edge');
    const externalPending = new Map();
    const handlers = createAcpHandlers({
      externalPending,
      liveness: {
        isAlive: () => alive,
        ensureAlive: () => {
          if (!alive) throw new Error('aborted');
        },
      },
      isOpened: () => true,
      getTurn: () => turn,
      onSessionMeta: () => undefined,
      elicitation: { form: true, url: false },
      onElicitationRequest: () => undefined,
      closingGracefully: () => closingGracefully,
      onEnd: () => undefined,
    });
    const peer = createJsonRpcPeer({
      header: 'jsonrpc-2.0',
      requestTimeoutMs: 5_000,
      send: (line) => sent.push(line),
      onNotification: handlers.onNotification,
      onRequest: handlers.onRequest,
    });

    // Unadvertised url elicitation/complete emits unhandled delta on active turn.
    peer.receive(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'elicitation/complete',
        params: { elicitationId: 'u-1' },
      }),
    );
    // Hold one session-scoped elicitation in turn.pending, then collide with request-scoped same id.
    peer.receive(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'dup-1',
        method: 'elicitation/create',
        params: {
          sessionId: 's-1',
          mode: 'form',
          message: 'first',
          requestedSchema: { type: 'object', properties: {} },
        },
      }),
    );
    peer.receive(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'dup-1',
        method: 'elicitation/create',
        params: {
          requestId: 9,
          mode: 'form',
          message: 'duplicate',
          requestedSchema: { type: 'object', properties: {} },
        },
      }),
    );
    await promiseJobsRan();
    expect(sent.map((line) => JSON.parse(line))).toEqual([
      {
        jsonrpc: '2.0',
        id: 'dup-1',
        error: {
          code: -32603,
          message: 'Duplicate pending external ACP elicitation request dup-1',
        },
      },
    ]);

    // Graceful close answers late elicitation/create with { action: 'cancel' }.
    sent.length = 0;
    alive = false;
    closingGracefully = true;
    peer.receive(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'late-graceful',
        method: 'elicitation/create',
        params: {
          sessionId: 's-1',
          mode: 'form',
          message: 'late',
          requestedSchema: { type: 'object' },
        },
      }),
    );
    await promiseJobsRan();
    expect(sent.map((line) => JSON.parse(line))).toEqual([
      { jsonrpc: '2.0', id: 'late-graceful', result: { action: 'cancel' } },
    ]);

    // Non-graceful close (abort/disconnect) writes ZERO frames.
    sent.length = 0;
    closingGracefully = false;
    peer.receive(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'late-aborted',
        method: 'elicitation/create',
        params: {
          sessionId: 's-1',
          mode: 'form',
          message: 'aborted',
          requestedSchema: { type: 'object' },
        },
      }),
    );
    await promiseJobsRan();
    expect(sent).toEqual([]);

    // Disabled elicitation during graceful close refuses with -32601 (never cancel).
    const sentDisabled: string[] = [];
    const disabledHandlers = createAcpHandlers({
      externalPending: new Map(),
      liveness: {
        isAlive: () => false,
        ensureAlive: () => {
          throw new Error('closing');
        },
      },
      isOpened: () => true,
      getTurn: () => undefined,
      onSessionMeta: () => undefined,
      elicitation: { form: false, url: false },
      closingGracefully: () => true,
      onEnd: () => undefined,
    });
    const disabledPeer = createJsonRpcPeer({
      header: 'jsonrpc-2.0',
      requestTimeoutMs: 5_000,
      send: (line) => sentDisabled.push(line),
      onNotification: disabledHandlers.onNotification,
      onRequest: disabledHandlers.onRequest,
    });
    disabledPeer.receive(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'late-disabled',
        method: 'elicitation/create',
        params: {
          sessionId: 's-1',
          mode: 'form',
          message: 'disabled',
          requestedSchema: { type: 'object' },
        },
      }),
    );
    await promiseJobsRan();
    expect(sentDisabled.map((line) => JSON.parse(line))).toEqual([
      {
        jsonrpc: '2.0',
        id: 'late-disabled',
        error: {
          code: -32601,
          message: 'elicitation/create is not handled by this executor',
        },
      },
    ]);

    // Verify unhandled delta was recorded on active turn for unadvertised elicitation/complete.
    turn.channel.close();
    const recorded: ExecutorDelta[] = [];
    for await (const delta of turn.channel) recorded.push(delta);
    expect(
      recorded.some(
        (d) =>
          d.type === 'error' &&
          d.kind === 'unhandled' &&
          d.raw.type === 'elicitation/complete',
      ),
    ).toBe(true);

    // Reverse duplicate: externalPending -> turn.pending returns -32603.
    const sentRev: string[] = [];
    const revTurn = newAcpTurn('t-rev');
    const revHandlers = createAcpHandlers({
      externalPending: new Map(),
      liveness: { isAlive: () => true, ensureAlive: () => undefined },
      isOpened: () => true,
      getTurn: () => revTurn,
      onSessionMeta: () => undefined,
      elicitation: { form: true, url: false },
      onElicitationRequest: () => undefined,
      closingGracefully: () => false,
      onEnd: () => undefined,
    });
    const revPeer = createJsonRpcPeer({
      header: 'jsonrpc-2.0',
      requestTimeoutMs: 5_000,
      send: (line) => sentRev.push(line),
      onNotification: revHandlers.onNotification,
      onRequest: revHandlers.onRequest,
    });
    revPeer.receive(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'dup-rev',
        method: 'elicitation/create',
        params: {
          requestId: 11,
          mode: 'form',
          message: 'ext first',
          requestedSchema: { type: 'object', properties: {} },
        },
      }),
    );
    revPeer.receive(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'dup-rev',
        method: 'elicitation/create',
        params: {
          sessionId: 's-1',
          mode: 'form',
          message: 'turn duplicate',
          requestedSchema: { type: 'object', properties: {} },
        },
      }),
    );
    await promiseJobsRan();
    expect(sentRev.map((line) => JSON.parse(line))).toEqual([
      {
        jsonrpc: '2.0',
        id: 'dup-rev',
        error: {
          code: -32603,
          message: 'Duplicate pending ACP elicitation request dup-rev',
        },
      },
    ]);

    // Malformed elicitation/complete under url: true emits unhandled deltas without invoking hook.
    const badCompleteTurn = newAcpTurn('t-bad-complete');
    const badCompleteCalls: AcpElicitationCompleteEvent[] = [];
    const badCompleteHandlers = createAcpHandlers({
      externalPending: new Map(),
      liveness: { isAlive: () => true, ensureAlive: () => undefined },
      isOpened: () => true,
      getTurn: () => badCompleteTurn,
      onSessionMeta: () => undefined,
      elicitation: { form: false, url: true },
      onElicitationComplete: (event) => badCompleteCalls.push(event),
      closingGracefully: () => false,
      onEnd: () => undefined,
    });
    badCompleteHandlers.onNotification('elicitation/complete', {});
    badCompleteHandlers.onNotification('elicitation/complete', { elicitationId: '' });
    badCompleteTurn.channel.close();
    const badCompleteDeltas: ExecutorDelta[] = [];
    for await (const delta of badCompleteTurn.channel) badCompleteDeltas.push(delta);
    expect(badCompleteCalls).toEqual([]);
    expect(
      badCompleteDeltas.filter(
        (d) =>
          d.type === 'error' &&
          d.kind === 'unhandled' &&
          d.raw.type === 'elicitation/complete',
      ),
    ).toHaveLength(2);
  });

  test('handles unprojectable requestedSchema fallback without fields, explicit cancel/decline/accept _meta replies, default external-only delivery, and unadvertised form rejection', () =>
    inScratch('acp-elicit-fallback-meta', async (root) => {
      const script = await writeElicitAgent(
        root,
        'fallback-agent',
        `
        let promptId = null;
        for await (const line of createInterface({ input: process.stdin })) {
          const msg = JSON.parse(line);
          if (msg.method === undefined) {
            record('responses.jsonl', msg);
            if (msg.id === 'el-unproj') {
              write({
                id: 'el-cancel',
                method: 'elicitation/create',
                params: {
                  sessionId: 's-fb',
                  mode: 'form',
                  message: 'Cancel explicitly',
                  requestedSchema: { type: 'object', properties: { x: { type: 'string' } } },
                },
              });
            } else if (msg.id === 'el-cancel') {
              write({
                id: 'el-decline',
                method: 'elicitation/create',
                params: {
                  sessionId: 's-fb',
                  mode: 'form',
                  message: 'Decline explicitly',
                  requestedSchema: { type: 'object', properties: { x: { type: 'string' } } },
                },
              });
            } else if (msg.id === 'el-decline') {
              write({ id: promptId, result: { stopReason: 'end_turn' } });
              write({
                id: 'el-ext-unproj',
                method: 'elicitation/create',
                params: {
                  sessionId: 's-fb',
                  mode: 'form',
                  message: 'External unprojectable',
                  requestedSchema: {
                    type: 'object',
                    oneOf: [{ required: ['a'] }, { required: ['b'] }],
                    properties: { a: { type: 'string' }, b: { type: 'string' } },
                  },
                },
              });
            }
            continue;
          }
          if (msg.method === 'initialize') {
            write({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
          } else if (msg.method === 'session/new') {
            write({ id: msg.id, result: { sessionId: 's-fb' } });
          } else if (msg.method === 'session/prompt') {
            promptId = msg.id;
            write({
              id: 'el-unproj',
              method: 'elicitation/create',
              params: {
                sessionId: 's-fb',
                mode: 'form',
                message: 'Complex schema',
                requestedSchema: {
                  type: 'object',
                  allOf: [],
                  properties: { nested: { type: 'object' } },
                },
              },
            });
          }
        }
        `,
      );
      const profile = profileIn(root, 'fb');
      const seenExternal: AcpElicitationRequestEvent[] = [];
      const externalDone = Promise.withResolvers<void>();
      // Deliberately omit elicitationRequestDelivery (default 'external-only') while onElicitationRequest is set.
      const session = await createAcpDriver({
        executable: process.execPath,
        args: [script],
        ambient: ambientIn(root),
        elicitation: { form: true },
        onElicitationRequest: async (event) => {
          seenExternal.push(event);
          expect(event.duringActiveTurn).toBe(false);
          expect(event.fields).toBeUndefined();
          expect(
            typeof event.delta.input === 'object' &&
              event.delta.input !== null &&
              'fields' in event.delta.input,
          ).toBe(false);
          await event.respond({ kind: 'input', value: { action: 'cancel' } });
          externalDone.resolve();
        },
      }).open({ profile, cwd: root });
      try {
        const turn = await session.startTurn({
          turnId: 't-fb',
          clientId: crypto.randomUUID(),
          input: [{ type: 'text', text: 'go' }],
        });
        for await (const delta of turn.deltas) {
          if (delta.type !== 'request') continue;
          if (delta.interactionId === 'el-unproj') {
            expect(seenExternal).toHaveLength(0);
            expect(delta.input).toEqual({
              mode: 'form',
              message: 'Complex schema',
              sessionId: 's-fb',
              requestedSchema: {
                type: 'object',
                allOf: [],
                properties: { nested: { type: 'object' } },
              },
            });
            expect(
              typeof delta.input === 'object' &&
                delta.input !== null &&
                'fields' in delta.input,
            ).toBe(false);
            await session.respond(delta.interactionId, {
              kind: 'input',
              value: {
                action: 'accept',
                content: { raw: 'ok' },
                _meta: { trace: 'a1' },
              },
            });
          } else if (delta.interactionId === 'el-cancel') {
            await session.respond(delta.interactionId, {
              kind: 'input',
              value: { action: 'cancel', _meta: { why: 'esc' } },
            });
          } else if (delta.interactionId === 'el-decline') {
            await session.respond(delta.interactionId, {
              kind: 'input',
              value: { action: 'decline', _meta: { why: 'nope' } },
            });
          }
        }
        await externalDone.promise;
        expect(seenExternal.map((event) => event.interactionId)).toEqual([
          'el-ext-unproj',
        ]);
        const responses = await waitForFileLine(
          join(profile.home, 'responses.jsonl'),
          (entry) => entry.id === 'el-ext-unproj',
        );
        expect(responses).toEqual([
          {
            jsonrpc: '2.0',
            id: 'el-unproj',
            result: { action: 'accept', content: { raw: 'ok' }, _meta: { trace: 'a1' } },
          },
          {
            jsonrpc: '2.0',
            id: 'el-cancel',
            result: { action: 'cancel', _meta: { why: 'esc' } },
          },
          {
            jsonrpc: '2.0',
            id: 'el-decline',
            result: { action: 'decline', _meta: { why: 'nope' } },
          },
          { jsonrpc: '2.0', id: 'el-ext-unproj', result: { action: 'cancel' } },
        ]);
      } finally {
        await session.close();
      }

      // Symmetric unadvertised mode: form elicitation under url-only driver returns -32602.
      const urlOnlyScript = await writeElicitAgent(
        root,
        'url-only-agent',
        `
        let promptId = null;
        for await (const line of createInterface({ input: process.stdin })) {
          const msg = JSON.parse(line);
          if (msg.method === undefined) {
            record('responses.jsonl', msg);
            if (msg.id === 'unadvertised-form') {
              write({ id: promptId, result: { stopReason: 'end_turn' } });
            }
            continue;
          }
          if (msg.method === 'initialize') {
            write({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
          } else if (msg.method === 'session/new') {
            write({ id: msg.id, result: { sessionId: 's-uo' } });
          } else if (msg.method === 'session/prompt') {
            promptId = msg.id;
            write({
              id: 'unadvertised-form',
              method: 'elicitation/create',
              params: {
                sessionId: 's-uo',
                mode: 'form',
                message: 'form not advertised',
                requestedSchema: { type: 'object' },
              },
            });
          }
        }
        `,
      );
      const urlOnlyProfile = profileIn(root, 'url-only');
      const urlOnlySession = await createAcpDriver({
        executable: process.execPath,
        args: [urlOnlyScript],
        ambient: ambientIn(root),
        elicitation: { url: true },
      }).open({ profile: urlOnlyProfile, cwd: root });
      try {
        await drain(
          await urlOnlySession.startTurn({
            turnId: 't-uo',
            clientId: crypto.randomUUID(),
            input: [{ type: 'text', text: 'go' }],
          }),
        );
      } finally {
        await urlOnlySession.close();
      }
      const urlOnlyResponses = (
        await readJsonLines(join(urlOnlyProfile.home, 'responses.jsonl'))
      ).map((r) => RecordedLineSchema.parse(r));
      expect(urlOnlyResponses).toHaveLength(1);
      expect(urlOnlyResponses[0]?.error?.code).toBe(-32602);
    }));

  test('cancels pre-open request-scoped elicitation on session/new failure and writes zero frames on AbortSignal during pre-open and active/external elicitations', () =>
    inScratch('acp-elicit-preopen-abort', async (root) => {
      // 1. Pre-open session/new failure flushes { action: 'cancel' } via stop().
      const failMarker = join(root, 'fail-open.marker');
      const preFailScript = await writeElicitAgent(
        root,
        'pre-fail-agent',
        `
        import { existsSync } from 'node:fs';
        let openId = null;
        for await (const line of createInterface({ input: process.stdin })) {
          const msg = JSON.parse(line);
          if (msg.method === undefined) {
            record('responses.jsonl', msg);
            continue;
          }
          if (msg.method === 'initialize') {
            write({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
          } else if (msg.method === 'session/new') {
            openId = msg.id;
            write({
              id: 'pre-fail',
              method: 'elicitation/create',
              params: {
                requestId: 'open-1',
                mode: 'form',
                message: 'Auth form',
                requestedSchema: { type: 'object', properties: { token: { type: 'string' } } },
              },
            });
            const timer = setInterval(() => {
              if (!existsSync(${JSON.stringify(failMarker)})) return;
              clearInterval(timer);
              write({ id: openId, error: { code: -32000, message: 'auth failed' } });
            }, 5);
          }
        }
        `,
      );
      const failProfile = profileIn(root, 'pre-fail');
      await expect(
        createAcpDriver({
          executable: process.execPath,
          args: [preFailScript],
          ambient: ambientIn(root),
          elicitation: { form: true },
          onElicitationRequest: async () => {
            await writeFile(failMarker, 'go');
          },
        }).open({ profile: failProfile, cwd: root }),
      ).rejects.toThrow(/auth failed/);
      const failResponses = await waitForFileLine(
        join(failProfile.home, 'responses.jsonl'),
        (entry) => entry.id === 'pre-fail',
      );
      expect(failResponses).toEqual([
        { jsonrpc: '2.0', id: 'pre-fail', result: { action: 'cancel' } },
      ]);

      // 2. Caller AbortSignal during pre-open held elicitation writes 0 frames and rejects respond with exact reason.
      const preAbortScript = await writeElicitAgent(
        root,
        'pre-abort-agent',
        `
        for await (const line of createInterface({ input: process.stdin })) {
          const msg = JSON.parse(line);
          if (msg.method === undefined) {
            record('responses.jsonl', msg);
            continue;
          }
          if (msg.method === 'initialize') {
            write({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
          } else if (msg.method === 'session/new') {
            write({
              id: 'pre-abort',
              method: 'elicitation/create',
              params: {
                requestId: 'open-2',
                mode: 'form',
                message: 'Aborted pre-open',
                requestedSchema: { type: 'object', properties: {} },
              },
            });
          }
        }
        `,
      );
      const preAbortProfile = profileIn(root, 'pre-abort');
      const preAbortController = new AbortController();
      const preAbortReason = new Error('caller-aborted-pre-open');
      const preAbortEvent = Promise.withResolvers<AcpElicitationRequestEvent>();
      const opening = createAcpDriver({
        executable: process.execPath,
        args: [preAbortScript],
        ambient: ambientIn(root),
        elicitation: { form: true },
        onElicitationRequest: (event) => {
          preAbortEvent.resolve(event);
        },
      }).open({ profile: preAbortProfile, cwd: root, signal: preAbortController.signal });
      const heldPreAbort = await preAbortEvent.promise;
      preAbortController.abort(preAbortReason);
      await expect(opening).rejects.toBe(preAbortReason);
      await expect(
        heldPreAbort.respond({ kind: 'input', value: { action: 'accept' } }),
      ).rejects.toBe(preAbortReason);
      await Bun.sleep(50);
      expect(existsSync(join(preAbortProfile.home, 'responses.jsonl'))).toBe(false);

      // 3. Real child-process AbortSignal with pending active + external elicitation writes 0 frames
      // and rejects event.respond / session.respond / turn.respond with exact abortReason.
      const liveAbortScript = await writeElicitAgent(
        root,
        'live-abort-agent',
        `
        for await (const line of createInterface({ input: process.stdin })) {
          const msg = JSON.parse(line);
          if (msg.method === undefined) {
            record('responses.jsonl', msg);
            continue;
          }
          if (msg.method === 'initialize') {
            write({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
          } else if (msg.method === 'session/new') {
            write({ id: msg.id, result: { sessionId: 's-live-abort' } });
          } else if (msg.method === 'session/prompt') {
            write({
              id: 'el-live-act',
              method: 'elicitation/create',
              params: {
                sessionId: 's-live-abort',
                mode: 'form',
                message: 'Active held',
                requestedSchema: { type: 'object', properties: {} },
              },
            });
            write({
              id: 'el-live-ext',
              method: 'elicitation/create',
              params: {
                requestId: 901,
                mode: 'form',
                message: 'External held',
                requestedSchema: { type: 'object', properties: {} },
              },
            });
          }
        }
        `,
      );
      const liveAbortProfile = profileIn(root, 'live-abort');
      const liveAbortController = new AbortController();
      const liveAbortReason = new Error('caller-aborted-live-session');
      const liveExtEvent = Promise.withResolvers<AcpElicitationRequestEvent>();
      const liveSession = await createAcpDriver({
        executable: process.execPath,
        args: [liveAbortScript],
        ambient: ambientIn(root),
        elicitation: { form: true },
        onElicitationRequest: (event) => {
          liveExtEvent.resolve(event);
        },
      }).open({
        profile: liveAbortProfile,
        cwd: root,
        signal: liveAbortController.signal,
      });
      const liveTurn = await liveSession.startTurn({
        turnId: 't-live-abort',
        clientId: crypto.randomUUID(),
        input: [{ type: 'text', text: 'go' }],
      });
      const liveIter = liveTurn.deltas[Symbol.asyncIterator]();
      const firstLive = await liveIter.next();
      expect(firstLive.done).toBe(false);
      expect(firstLive.value).toMatchObject({
        type: 'request',
        interactionId: 'el-live-act',
      });
      const heldLiveExt = await liveExtEvent.promise;
      liveAbortController.abort(liveAbortReason);
      await expect(liveIter.next()).rejects.toBe(liveAbortReason);
      await expect(
        heldLiveExt.respond({ kind: 'input', value: { action: 'accept' } }),
      ).rejects.toBe(liveAbortReason);
      await expect(
        liveSession.respond('el-live-act', {
          kind: 'input',
          value: { action: 'accept' },
        }),
      ).rejects.toBe(liveAbortReason);
      await expect(
        liveSession.respond('el-live-ext', {
          kind: 'input',
          value: { action: 'accept' },
        }),
      ).rejects.toBe(liveAbortReason);
      await expect(
        liveTurn.respond('el-live-act', { kind: 'input', value: { action: 'accept' } }),
      ).rejects.toBe(liveAbortReason);
      await Bun.sleep(50);
      expect(existsSync(join(liveAbortProfile.home, 'responses.jsonl'))).toBe(false);
      await liveSession.close();
    }));
});

describe('projectAcpElicitationFormFields and ACP elicitation schemas', () => {
  test('projects all ACP v1 field types, null optional fields, per-prefix BigInt sorting, and safe _other folding', () => {
    const projected = projectAcpElicitationFormFields({
      type: 'object',
      properties: {
        q1: { type: 'string', title: 'Q1', enum: ['a', 'b'], default: null },
        q1_other: { type: 'string', title: 'Other' },
        q10: {
          type: 'array',
          title: 'Q10',
          items: {
            anyOf: [
              { const: 'x', title: 'Same' },
              { const: 'y', title: 'Same' },
            ],
          },
          minItems: 0,
          maxItems: 2,
          uniqueItems: true,
        },
        q10__other: { type: 'string' },
        qa1: { type: 'boolean', default: true },
        q2: { type: 'integer', minimum: 1, maximum: 10, default: 5 },
        q: { type: 'number', minimum: 0.5, maximum: 9.5, default: 2.5 },
        constructor: { type: 'string', format: 'email', minLength: 3, maxLength: 64 },
        toString: { type: 'string', enum: ['one', 'two'] },
        toString_other: { type: 'string' },
        big9007199254740993: { type: 'string' },
        big9007199254740992: { type: 'string' },
      },
      required: ['toString'],
    });
    expect(projected?.map((field) => field.id)).toEqual([
      'q1',
      'q2',
      'qa1',
      'q10',
      'q',
      'constructor',
      'toString',
      'toString_other',
      'big9007199254740992',
      'big9007199254740993',
    ]);
    expect(projected?.[0]).toMatchObject({
      id: 'q1',
      kind: 'choice',
      otherFieldId: 'q1_other',
    });
    // Duplicate titles with distinct const values are preserved.
    expect(projected?.[3]).toMatchObject({
      id: 'q10',
      kind: 'multi-choice',
      otherFieldId: 'q10__other',
      options: [
        { value: 'x', label: 'Same' },
        { value: 'y', label: 'Same' },
      ],
    });
    // Required single-select does NOT fold its `_other` companion.
    expect(projected?.find((f) => f.id === 'toString')?.otherFieldId).toBeUndefined();
    expect(projected?.find((f) => f.id === 'toString_other')).toMatchObject({
      id: 'toString_other',
      kind: 'text',
      required: false,
    });

    // Omitted properties defaults to empty fields array.
    expect(projectAcpElicitationFormFields({ type: 'object', required: null })).toEqual(
      [],
    );
    // Unrelated keys preserve exact wire order.
    expect(
      projectAcpElicitationFormFields({
        type: 'object',
        properties: {
          name: { type: 'string' },
          email: { type: 'string', format: 'email' },
        },
      })?.map((f) => f.id),
    ).toEqual(['name', 'email']);
    // Unfolded companion stays attached to its parent slot when parent is reordered.
    expect(
      projectAcpElicitationFormFields({
        type: 'object',
        properties: {
          q1: { type: 'string', enum: ['a'] },
          q10: { type: 'string', enum: ['b'] },
          q10_other: { type: 'string', minLength: 1 },
          q2: { type: 'string', enum: ['c'] },
          q2_other: { type: 'string', minLength: 1 },
        },
      })?.map((f) => f.id),
    ).toEqual(['q1', 'q2', 'q2_other', 'q10', 'q10_other']);
    // Ambiguous `_other` + `__other` does not fold either.
    expect(
      projectAcpElicitationFormFields({
        type: 'object',
        properties: {
          q1: { type: 'string', enum: ['a'] },
          q1_other: { type: 'string' },
          q1__other: { type: 'string' },
        },
      })?.map((f) => f.id),
    ).toEqual(['q1', 'q1_other', 'q1__other']);
    // Chained `_other` trailers never silently drop deeper fields and move with their root slot.
    expect(
      projectAcpElicitationFormFields({
        type: 'object',
        properties: {
          a: { type: 'string' },
          a_other: { type: 'string' },
          a_other_other: { type: 'string' },
        },
      })?.map((f) => f.id),
    ).toEqual(['a', 'a_other', 'a_other_other']);
    expect(
      projectAcpElicitationFormFields({
        type: 'object',
        properties: {
          q1: { type: 'string', enum: ['a'] },
          q1_other: { type: 'string' },
          q1_other_other: { type: 'string' },
          q10: { type: 'string', enum: ['b'] },
          q10_other: { type: 'string' },
          q10_other_other: { type: 'string' },
          q2: { type: 'string', enum: ['c'] },
          q2_other: { type: 'string' },
          q2_other_other: { type: 'string' },
        },
        required: ['q1', 'q2', 'q10'],
      })?.map((f) => f.id),
    ).toEqual([
      'q1',
      'q1_other',
      'q1_other_other',
      'q2',
      'q2_other',
      'q2_other_other',
      'q10',
      'q10_other',
      'q10_other_other',
    ]);
    // Required multi-choice: minItems >= 1 does NOT fold `_other`, while minItems: 0 or omitted DOES fold.
    const requiredMulti = projectAcpElicitationFormFields({
      type: 'object',
      properties: {
        strict: {
          type: 'array',
          items: { type: 'string', enum: ['a', 'b'] },
          minItems: 1,
        },
        strict_other: { type: 'string' },
        zero: { type: 'array', items: { type: 'string', enum: ['a', 'b'] }, minItems: 0 },
        zero_other: { type: 'string' },
        open: {
          type: 'array',
          items: {
            type: 'string',
            anyOf: [
              { const: 'a', title: 'Alpha' },
              { const: 'b', title: 'Beta' },
            ],
          },
          default: ['a'],
        },
        open_other: { type: 'string' },
      },
      required: ['strict', 'zero', 'open'],
    });
    expect(requiredMulti?.map((f) => f.id)).toEqual([
      'strict',
      'strict_other',
      'zero',
      'open',
    ]);
    expect(requiredMulti?.find((f) => f.id === 'strict')?.otherFieldId).toBeUndefined();
    expect(requiredMulti?.find((f) => f.id === 'zero')?.otherFieldId).toBe('zero_other');
    expect(requiredMulti?.find((f) => f.id === 'open')).toMatchObject({
      id: 'open',
      kind: 'multi-choice',
      otherFieldId: 'open_other',
      default: ['a'],
      options: [
        { value: 'a', label: 'Alpha' },
        { value: 'b', label: 'Beta' },
      ],
    });
  });

  test('returns undefined on unsupported, inconsistent, or __proto__ form schemas without silently dropping fields', () => {
    const withProto = JSON.parse(
      '{"type":"object","properties":{"__proto__":{"type":"string"},"ok":{"type":"string"}}}',
    );
    for (const bad of [
      withProto,
      { type: 'array', properties: {} },
      { type: 'object', allOf: [], properties: {} },
      {
        type: 'object',
        oneOf: [{ required: ['a'] }, { required: ['b'] }],
        properties: { a: { type: 'string' }, b: { type: 'string' } },
      },
      {
        type: 'object',
        anyOf: [{ required: ['a'] }],
        properties: { a: { type: 'string' } },
      },
      { type: 'object', const: { a: '1' }, properties: { a: { type: 'string' } } },
      { type: 'object', enum: [{ a: '1' }], properties: { a: { type: 'string' } } },
      {
        type: 'object',
        patternProperties: { '^x_': { type: 'string' } },
        properties: {},
      },
      {
        type: 'object',
        dependentRequired: { a: ['b'] },
        properties: { a: { type: 'string' }, b: { type: 'string' } },
      },
      {
        type: 'object',
        dependentSchemas: { a: { required: ['b'] } },
        properties: { a: { type: 'string' }, b: { type: 'string' } },
      },
      { type: 'object', properties: { nested: { type: 'object' } } },
      { type: 'object', properties: { empty: { type: 'string', enum: [] } } },
      {
        type: 'object',
        properties: {
          strAnyOf: { type: 'string', anyOf: [{ const: 'x', title: 'X' }] },
        },
      },
      { type: 'object', properties: { strConst: { type: 'string', const: 'fixed' } } },
      {
        type: 'object',
        properties: {
          q1: { type: 'string', enum: ['a'] },
          q1_other: { type: 'string', const: 'fixed' },
        },
      },
      { type: 'object', properties: { numEnum: { type: 'number', enum: [1, 2] } } },
      { type: 'object', properties: { intConst: { type: 'integer', const: 1 } } },
      { type: 'object', properties: { boolConst: { type: 'boolean', const: true } } },
      {
        type: 'object',
        properties: {
          arrEnum: {
            type: 'array',
            enum: [['a']],
            items: { type: 'string', enum: ['a'] },
          },
        },
      },
      {
        type: 'object',
        properties: {
          arrItemOneOf: { type: 'array', items: { oneOf: [{ const: 'a', title: 'A' }] } },
        },
      },
      {
        type: 'object',
        properties: {
          arrItemConst: { type: 'array', items: { type: 'string', const: 'a' } },
        },
      },
      {
        type: 'object',
        properties: {
          badTitledOpt: {
            type: 'string',
            oneOf: [{ const: 'a', title: 'A', allOf: [] }],
          },
        },
      },
      {
        type: 'object',
        properties: {
          badChoiceDef: { type: 'string', enum: ['a', 'b'], default: 'NOT_IN_ENUM' },
        },
      },
      {
        type: 'object',
        properties: {
          badMultiDefVal: {
            type: 'array',
            items: { type: 'string', enum: ['a', 'b'] },
            default: ['z'],
          },
        },
      },
      {
        type: 'object',
        properties: {
          badMultiDefMin: {
            type: 'array',
            items: { type: 'string', enum: ['a', 'b'] },
            minItems: 2,
            default: ['a'],
          },
        },
      },
      {
        type: 'object',
        properties: {
          badMultiDefMax: {
            type: 'array',
            items: { type: 'string', enum: ['a', 'b'] },
            maxItems: 1,
            default: ['a', 'b'],
          },
        },
      },
      {
        type: 'object',
        properties: {
          badMultiDefDup: {
            type: 'array',
            items: { type: 'string', enum: ['a', 'b'] },
            uniqueItems: true,
            default: ['a', 'a'],
          },
        },
      },
      {
        type: 'object',
        properties: {
          badIntDefHigh: { type: 'integer', minimum: 1, maximum: 5, default: 99 },
        },
      },
      {
        type: 'object',
        properties: {
          badNumDefLow: { type: 'number', minimum: 2, maximum: 5, default: 1.5 },
        },
      },
      {
        type: 'object',
        properties: {
          badTextDefShort: { type: 'string', minLength: 3, default: 'ab' },
        },
      },
      {
        type: 'object',
        properties: {
          badTextDefLong: { type: 'string', maxLength: 2, default: 'abc' },
        },
      },
      {
        type: 'object',
        properties: {
          both: { type: 'string', enum: ['a'], oneOf: [{ const: 'a', title: 'A' }] },
        },
      },
      {
        type: 'object',
        properties: {
          dup: {
            type: 'string',
            oneOf: [
              { const: 'a', title: 'A' },
              { const: 'a', title: 'B' },
            ],
          },
        },
      },
      { type: 'object', properties: { badFmt: { type: 'string', format: 'ipv4' } } },
      {
        type: 'object',
        properties: { badLen: { type: 'string', minLength: 5, maxLength: 2 } },
      },
      { type: 'object', properties: { badNum: { type: 'integer', minimum: 1.5 } } },
      {
        type: 'object',
        properties: { badRange: { type: 'number', minimum: 10, maximum: 5 } },
      },
      {
        type: 'object',
        properties: { badArr: { type: 'array', items: { type: 'string' } } },
      },
      {
        type: 'object',
        properties: {
          badMin: { type: 'array', items: { type: 'string', enum: ['a'] }, minItems: 2 },
        },
      },
      { type: 'object', properties: { a: { type: 'string' } }, required: ['missing'] },
    ]) {
      expect(projectAcpElicitationFormFields(bad)).toBeUndefined();
    }

    // Schema boundary sanity checks.
    expect(
      AcpElicitationRequestSchema.safeParse({
        sessionId: 's',
        mode: 'form',
        message: 'm',
        requestedSchema: { type: 'object' },
      }).success,
    ).toBe(true);
    expect(
      AcpElicitationAnswerSchema.safeParse({
        action: 'accept',
        content: { a: 'x', b: 1, c: true, d: ['y'] },
      }).success,
    ).toBe(true);
    expect(
      AcpElicitationAnswerSchema.safeParse({
        action: 'accept',
        content: { bad: Number.NaN },
      }).success,
    ).toBe(false);
  });
});
