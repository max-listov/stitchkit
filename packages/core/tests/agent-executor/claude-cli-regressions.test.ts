/**
 * Claude CLI driver regressions: the transcript path and its uuid match, open refusals that
 * leave no listener behind, `auth status` expiry and plan windows, and records with empty
 * tool ids and names, classified directly and end to end.
 */
import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import {
  classifyClaudeRecord,
  newClaudeTurnState,
} from '../../src/agent-executor/claude/classify';
import { createClaudeCliDriver } from '../../src/agent-executor/claude/cli-driver';
import { claudePlanWindows } from '../../src/agent-executor/claude/limits';
import {
  claudeTranscriptHasUuid,
  claudeTranscriptPath,
} from '../../src/agent-executor/claude/transcript';
import { projectExecutorDeltas } from '../../src/agent-executor/projection';
import { ExecutorDeltaSchema } from '../../src/agent-executor/vocabulary';
import {
  ambientIn,
  countedSignal,
  drainApproving,
  FAKE_CLAUDE,
  inScratch,
  readJsonLines,
  trackedPidFile,
  writeScenario,
} from '../support/engine-driver-harness';
import { reapAfterEachTest } from '../support/process-reaper';

reapAfterEachTest();

function claudeDriver(root: string) {
  return createClaudeCliDriver({
    executable: process.execPath,
    prefixArgs: [FAKE_CLAUDE],
    ambient: ambientIn(root),
  });
}

function claudeProfile(root: string, label: string, env: Record<string, string> = {}) {
  return {
    profileId: 'p',
    engine: 'claude-cli' as const,
    home: join(root, 'home'),
    env: { FAKE_ENGINE_PID_FILE: trackedPidFile(root, label), ...env },
  };
}

describe('Claude transcript', () => {
  test.each(['../escape', 'nested/id', '', 'a\\b', '..'])(
    'a session id %p that could leave the projects directory is refused',
    (sessionId) => {
      expect(() =>
        claudeTranscriptPath({ home: '/home/someone', cwd: '/work', sessionId }),
      ).toThrow(TypeError);
    },
  );

  test('a uuid is found only as the uuid field, not as text inside a message', () =>
    inScratch('transcript-uuid', async (root) => {
      const path = claudeTranscriptPath({
        home: join(root, 'home'),
        cwd: join(root, 'work'),
        sessionId: 'valid_session-1',
      });
      await Bun.write(
        path,
        [
          JSON.stringify({
            type: 'user',
            uuid: 'other-id',
            message: { text: 'contains target-uuid in text' },
          }),
          JSON.stringify({
            type: 'assistant',
            uuid: 'assistant-only-uuid',
            message: { text: 'assistant reply' },
          }),
          JSON.stringify({
            type: 'user',
            uuid: 'target-uuid',
            message: { text: 'real' },
          }),
        ].join('\n'),
      );
      expect(await claudeTranscriptHasUuid(path, 'target-uuid')).toBe(true);
      expect(await claudeTranscriptHasUuid(path, 'contains target-uuid')).toBe(false);
      expect(await claudeTranscriptHasUuid(path, 'assistant-only-uuid')).toBe(false);
    }));
});

describe('Claude CLI open', () => {
  test('a start that throws leaves no abort listener on the caller signal', () =>
    inScratch('claude-start-throws', async (root) => {
      const counted = countedSignal();
      const driver = createClaudeCliDriver({ executable: '', ambient: ambientIn(root) });
      await expect(
        driver.open({
          profile: claudeProfile(root, 'claude-bad'),
          cwd: root,
          signal: counted.signal,
        }),
      ).rejects.toThrow();
      expect(counted.listeners()).toBe(0);
    }));

  test('an abort while the transcript is checked rejects open with its reason', () =>
    inScratch('claude-abort-open', async (root) => {
      const aborted = new AbortController();
      const opening = claudeDriver(root).open({
        profile: claudeProfile(root, 'claude-aborted'),
        cwd: root,
        nativeThreadId: 'resume-id',
        signal: aborted.signal,
      });
      aborted.abort(new Error('claude-aborted-mid-open'));
      await expect(opening).rejects.toThrow('claude-aborted-mid-open');
    }));
});

describe('Claude status and plan windows', () => {
  const statusOf = (root: string, authStatus: Record<string, unknown>) =>
    claudeDriver(root).status(
      claudeProfile(root, 'claude-status', {
        FAKE_CLAUDE_AUTH_STATUS: JSON.stringify(authStatus),
      }),
    );

  test.each([
    ['seconds in the future', () => Math.floor(Date.now() / 1000) + 3600],
    ['seconds in the past', () => Math.floor(Date.now() / 1000) - 3600],
    ['milliseconds in the future', () => Date.now() + 3_600_000],
    ['milliseconds in the past', () => Date.now() - 3_600_000],
  ])('an epoch loginExpiresAt (%s) is not a form the CLI writes: unknown', (_, at) =>
    inScratch('claude-expiry-epoch', async (root) => {
      const status = await statusOf(root, {
        loggedIn: true,
        authMethod: 'claude.ai',
        loginExpiresAt: at(),
      });
      expect(status.login.state).toBe('unknown');
    }),
  );

  test('an ISO loginExpiresAt in the future is signed-in', () =>
    inScratch('claude-expiry-iso', async (root) => {
      const loginExpiresAt = new Date(Date.now() + 3_600_000).toISOString();
      const status = await statusOf(root, {
        loggedIn: true,
        authMethod: 'claude.ai',
        loginExpiresAt,
      });
      expect(status.login.state).toBe('signed-in');
    }));

  test('an unreadable loginExpiresAt is unknown', () =>
    inScratch('claude-expiry-invalid', async (root) => {
      const status = await statusOf(root, {
        loggedIn: true,
        authMethod: 'claude.ai',
        loginExpiresAt: 'not-a-valid-date',
      });
      expect(status.login.state).toBe('unknown');
    }));

  test('a Claude plan window whose resetsAt is out of the Date range keeps its usage', () => {
    expect(
      claudePlanWindows({
        unifiedWindows: { seven_day: { utilization: 0.5, resetsAt: 1e16 } },
      }),
    ).toEqual([{ name: 'seven_day', usedPercent: 50 }]);
  });
});

describe('Claude records with empty tool ids and names', () => {
  test('tool_use blocks with empty or null ids and names get positional ids and the unknown name', () => {
    const verdict = classifyClaudeRecord(
      {
        type: 'assistant',
        message: {
          id: 'msg-1',
          content: [
            { type: 'tool_use', id: '', name: '', input: { a: 1, b: undefined } },
            {
              type: 'tool_use',
              id: null,
              name: null,
              input: { ok: true, skipped: undefined },
            },
          ],
        },
      },
      newClaudeTurnState('t-direct'),
    );
    expect(verdict.kind).toBe('deltas');
    const deltas = verdict.kind === 'deltas' ? verdict.deltas : [];
    for (const delta of deltas) ExecutorDeltaSchema.parse(delta);
    expect(deltas).toMatchObject([
      { type: 'tool-call', callId: 'msg-1:0', toolName: 'unknown', input: { a: 1 } },
      { type: 'tool-call', callId: 'msg-1:1', toolName: 'unknown', input: { ok: true } },
    ]);
  });

  test('tool_result blocks with empty or null ids get positional ids and drop undefined values', () => {
    const verdict = classifyClaudeRecord(
      {
        type: 'user',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: '', content: { r: 1, u: undefined } },
            { type: 'tool_result', tool_use_id: null, content: { r: 2, u: undefined } },
          ],
        },
      },
      newClaudeTurnState('t-direct'),
    );
    expect(verdict.kind).toBe('deltas');
    const deltas = verdict.kind === 'deltas' ? verdict.deltas : [];
    for (const delta of deltas) ExecutorDeltaSchema.parse(delta);
    expect(deltas).toMatchObject([
      { type: 'tool-result', callId: 'result-0', toolName: 'unknown', output: { r: 1 } },
      { type: 'tool-result', callId: 'result-1', toolName: 'unknown', output: { r: 2 } },
    ]);
  });

  test('a can_use_tool request with an empty name and id names the tool "tool" and carries no callId', () => {
    const verdict = classifyClaudeRecord(
      {
        type: 'control_request',
        request_id: 'req-direct',
        request: {
          subtype: 'can_use_tool',
          tool_name: '',
          tool_use_id: '',
          input: { x: 1 },
        },
      },
      newClaudeTurnState('t-direct'),
    );
    expect(verdict.kind).toBe('request');
    if (verdict.kind !== 'request') return;
    ExecutorDeltaSchema.parse(verdict.delta);
    expect(verdict.delta.toolName).toBe('tool');
    expect(verdict.delta.callId).toBeUndefined();
  });

  test('the CLI driver turns such records into deltas that pass ExecutorDeltaSchema', () =>
    inScratch('claude-empty-ids', async (root) => {
      const scenario = await writeScenario(root, [
        { do: 'expect', type: 'user' },
        {
          do: 'emit',
          record: {
            type: 'assistant',
            message: {
              id: 'm1',
              content: [{ type: 'tool_use', id: '', name: '', input: {} }],
            },
          },
        },
        {
          do: 'emit',
          record: {
            type: 'control_request',
            request_id: 'req-empty',
            request: {
              subtype: 'can_use_tool',
              tool_name: '',
              tool_use_id: '',
              input: {},
            },
          },
        },
        { do: 'expect', type: 'control_response', subtype: 'success' },
        {
          do: 'emit',
          record: { type: 'result', subtype: 'success', is_error: false, result: 'ok' },
        },
      ]);
      const session = await claudeDriver(root).open({
        profile: claudeProfile(root, 'claude-empty', { FAKE_ENGINE_SCENARIO: scenario }),
        cwd: root,
      });
      try {
        const deltas = await drainApproving(
          await session.startTurn({
            turnId: 't-claude',
            clientId: crypto.randomUUID(),
            input: [{ type: 'text', text: 'hi' }],
          }),
        );
        for (const delta of deltas) ExecutorDeltaSchema.parse(delta);
        expect(deltas.some((delta) => delta.type === 'tool-call')).toBe(true);
        expect(deltas.some((delta) => delta.type === 'request')).toBe(true);
      } finally {
        await session.close();
      }
    }));
});

describe('Claude CLI control requests', () => {
  test('a control_request of a subtype the driver does not know is answered with an error, and the turn goes on', () =>
    inScratch('claude-unknown-control', async (root) => {
      const scenario = await writeScenario(root, [
        { do: 'expect', type: 'user' },
        {
          do: 'emit',
          record: {
            type: 'control_request',
            request_id: 'req-vendor',
            request: { subtype: 'vendor_future_request' },
          },
        },
        { do: 'expect', type: 'control_response', subtype: 'error' },
        {
          do: 'emit',
          record: { type: 'result', subtype: 'success', is_error: false, result: 'ok' },
        },
      ]);
      const profile = claudeProfile(root, 'claude-unknown-control', {
        FAKE_ENGINE_SCENARIO: scenario,
      });
      const session = await claudeDriver(root).open({ profile, cwd: root });
      try {
        const turn = await session.startTurn({
          turnId: 't-unknown-control',
          clientId: crypto.randomUUID(),
          input: [{ type: 'text', text: 'hi' }],
        });
        let timer: ReturnType<typeof setTimeout> | undefined;
        const deltas = await Promise.race([
          drainApproving(turn),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error('the CLI was left waiting for an answer')),
              3_000,
            );
          }),
        ]).finally(() => clearTimeout(timer));
        expect(deltas).toContainEqual(
          expect.objectContaining({
            type: 'error',
            kind: 'unhandled',
            raw: { source: 'claude', type: 'control_request/vendor_future_request' },
          }),
        );
        expect(deltas.at(-1)).toMatchObject({ type: 'turn-end', outcome: 'completed' });
        expect(await readJsonLines(join(profile.home, 'stdin.jsonl'))).toContainEqual({
          type: 'control_response',
          response: {
            subtype: 'error',
            request_id: 'req-vendor',
            error:
              'Claude control request vendor_future_request is not known to this driver',
          },
        });
      } finally {
        await session.close();
      }
    }));

  test('supports session-scoped approval rules, turn-cancelling deny, and preserves per-model usage without failing on null/malformed fields', () =>
    inScratch('claude-cli-session-approval-usage', async (root) => {
      const scenario = await writeScenario(root, [
        { do: 'expect', type: 'user' },
        {
          do: 'emit',
          record: {
            type: 'control_request',
            request_id: 'req-session',
            request: {
              subtype: 'can_use_tool',
              tool_name: 'Bash',
              tool_use_id: 'tu-1',
              input: { command: 'ls' },
            },
          },
        },
        { do: 'expect', type: 'control_response', subtype: 'success' },
        {
          do: 'emit',
          record: {
            type: 'control_request',
            request_id: 'req-suppressed',
            request: {
              subtype: 'can_use_tool',
              tool_name: 'Write',
              tool_use_id: 'tu-2',
              input: { path: 'a.txt' },
              suppress_always_allow_rule: true,
            },
          },
        },
        { do: 'expect', type: 'control_response', subtype: 'success' },
        {
          do: 'emit',
          record: {
            type: 'control_request',
            request_id: 'req-empty-tool',
            request: {
              subtype: 'can_use_tool',
              tool_name: '',
              tool_use_id: 'tu-3',
              input: { path: 'b.txt' },
            },
          },
        },
        { do: 'expect', type: 'control_response', subtype: 'success' },
        {
          do: 'emit',
          record: {
            type: 'result',
            subtype: 'success',
            is_error: false,
            total_cost_usd: 0.05,
            usage: {
              input_tokens: 100,
              output_tokens: 40,
              cache_read_input_tokens: null,
              cache_creation_input_tokens: 25,
              output_tokens_details: { thinking_tokens: 11 },
            },
            modelUsage: {
              'claude-sonnet-4-6': {
                inputTokens: 100,
                outputTokens: 40,
                cacheReadInputTokens: 10,
                cacheCreationInputTokens: 25,
                thinkingTokens: 11,
                webSearchRequests: 1,
                costUSD: 0.05,
                canonicalModel: 'claude-sonnet-4-6',
                provider: 'firstParty',
                costBasis: 'list',
              },
              toString: { inputTokens: 2, outputTokens: 3, costBasis: 'future_tier' },
              constructor: { inputTokens: 4, outputTokens: 5 },
              ['__proto__']: { inputTokens: 9, outputTokens: 9 },
              broken: { inputTokens: -5 },
            },
          },
        },
      ]);
      const profile = claudeProfile(root, 'claude-cli-session-appr', {
        FAKE_ENGINE_SCENARIO: scenario,
      });
      const session = await claudeDriver(root).open({ profile, cwd: root });
      try {
        const turn = await session.startTurn({
          turnId: 't-cli-appr',
          clientId: crypto.randomUUID(),
          input: [{ type: 'text', text: 'hi' }],
        });
        const deltas = [];
        for await (const delta of turn.deltas) {
          ExecutorDeltaSchema.parse(delta);
          deltas.push(delta);
          if (delta.type === 'request' && delta.interactionId === 'req-session') {
            await turn.respond(delta.interactionId, {
              kind: 'approve',
              scope: 'session',
            });
          } else if (
            delta.type === 'request' &&
            delta.interactionId === 'req-suppressed'
          ) {
            await expect(
              turn.respond(delta.interactionId, { kind: 'approve', scope: 'session' }),
            ).rejects.toThrow(TypeError);
            await turn.respond(delta.interactionId, {
              kind: 'deny',
              message: 'stop now',
              interrupt: true,
            });
          } else if (
            delta.type === 'request' &&
            delta.interactionId === 'req-empty-tool'
          ) {
            await expect(
              turn.respond(delta.interactionId, { kind: 'approve', scope: 'session' }),
            ).rejects.toThrow(TypeError);
            await turn.respond(delta.interactionId, { kind: 'approve', scope: 'once' });
          }
        }
        const usage = deltas.find((d) => d.type === 'usage');
        expect(usage).toMatchObject({
          inputTokens: 100,
          outputTokens: 40,
          cacheCreationInputTokens: 25,
          thinkingTokens: 11,
          costUsd: 0.05,
          modelUsage: {
            'claude-sonnet-4-6': {
              inputTokens: 100,
              outputTokens: 40,
              cacheReadInputTokens: 10,
              cacheCreationInputTokens: 25,
              thinkingTokens: 11,
              webSearchRequests: 1,
              costUsd: 0.05,
              canonicalModel: 'claude-sonnet-4-6',
              provider: 'firstParty',
              costBasis: 'list',
            },
            toString: { inputTokens: 2, outputTokens: 3 },
            constructor: { inputTokens: 4, outputTokens: 5 },
          },
        });
        if (usage?.type === 'usage') {
          expect(Object.hasOwn(usage.modelUsage ?? {}, '__proto__')).toBe(false);
          expect(
            new Map(Object.entries(usage.modelUsage ?? {})).get('toString')?.costBasis,
          ).toBeUndefined();
        }
        expect(deltas.at(-1)).toMatchObject({ type: 'turn-end', outcome: 'completed' });
        const stdin = await readJsonLines(join(profile.home, 'stdin.jsonl'));
        expect(stdin).toContainEqual({
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: 'req-session',
            response: {
              behavior: 'allow',
              updatedInput: { command: 'ls' },
              updatedPermissions: [
                {
                  type: 'addRules',
                  rules: [{ toolName: 'Bash' }],
                  behavior: 'allow',
                  destination: 'session',
                },
              ],
            },
          },
        });
        expect(stdin).toContainEqual({
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: 'req-suppressed',
            response: { behavior: 'deny', message: 'stop now', interrupt: true },
          },
        });
        expect(stdin).toContainEqual({
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: 'req-empty-tool',
            response: { behavior: 'allow', updatedInput: { path: 'b.txt' } },
          },
        });
      } finally {
        await session.close();
      }
    }));

  test('approve with updatedInput answers AskUserQuestion in Claude CLI and rejects non-object updatedInput without clearing pending', () =>
    inScratch('claude-cli-updated-input', async (root) => {
      const driver = claudeDriver(root);
      expect(driver.capabilities.updatedToolInput).toBe(true);
      const questions = [
        { question: 'Which database?', options: ['PostgreSQL', 'SQLite'] },
      ];
      const scenario = await writeScenario(root, [
        { do: 'expect', type: 'user' },
        {
          do: 'emit',
          record: {
            type: 'control_request',
            request_id: 'req-ask-user',
            request: {
              subtype: 'can_use_tool',
              tool_name: 'AskUserQuestion',
              tool_use_id: 'tu-ask-1',
              input: { questions },
            },
          },
        },
        { do: 'expect', type: 'control_response', subtype: 'success' },
        {
          do: 'emit',
          record: {
            type: 'result',
            subtype: 'success',
            is_error: false,
            result: 'answered',
          },
        },
      ]);
      const profile = claudeProfile(root, 'claude-cli-ask', {
        FAKE_ENGINE_SCENARIO: scenario,
      });
      const session = await driver.open({ profile, cwd: root });
      try {
        const turn = await session.startTurn({
          turnId: 't-cli-ask',
          clientId: crypto.randomUUID(),
          input: [{ type: 'text', text: 'ask me' }],
        });
        const deltas = [];
        for await (const delta of turn.deltas) {
          ExecutorDeltaSchema.parse(delta);
          deltas.push(delta);
          if (delta.type === 'request' && delta.interactionId === 'req-ask-user') {
            expect(delta.toolName).toBe('AskUserQuestion');
            // Non-object updatedInput is refused by schema without clearing the pending request.
            await expect(
              turn.respond(delta.interactionId, {
                kind: 'approve',
                // @ts-expect-error not what the type asks for: the test hands over exactly this
                updatedInput: 'not-an-object',
              }),
            ).rejects.toThrow();
            await expect(
              turn.respond(delta.interactionId, {
                kind: 'approve',
                // @ts-expect-error not what the type asks for: the test hands over exactly this
                updatedInput: ['not-an-object'],
              }),
            ).rejects.toThrow();
            await turn.respond(delta.interactionId, {
              kind: 'approve',
              updatedInput: {
                questions,
                answers: { 'Which database?': 'PostgreSQL' },
              },
            });
          }
        }
        expect(deltas.at(-1)).toMatchObject({ type: 'turn-end', outcome: 'completed' });
        const stdin = await readJsonLines(join(profile.home, 'stdin.jsonl'));
        expect(stdin).toContainEqual({
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: 'req-ask-user',
            response: {
              behavior: 'allow',
              updatedInput: {
                questions,
                answers: { 'Which database?': 'PostgreSQL' },
              },
            },
          },
        });
      } finally {
        await session.close();
      }
    }));

  test('compact_boundary emits ExecutorWindowDelta reset context and runtime task/retry/elicitation/tool_progress records do not emit unhandled in Claude CLI', () =>
    inScratch('claude-cli-compact-and-events', async (root) => {
      const scenario = await writeScenario(root, [
        { do: 'expect', type: 'user' },
        {
          do: 'emit',
          record: {
            type: 'stream_event',
            api_message_id: 'm-before',
            event: {
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'text_delta', text: 'stale-before-compact' },
            },
          },
        },
        {
          do: 'emit',
          record: {
            type: 'system',
            subtype: 'compact_boundary',
            uuid: 'cmp-1',
            session_id: 's1',
            compact_metadata: {
              trigger: 'auto',
              pre_tokens: 180_000,
              post_tokens: 12_000,
            },
          },
        },
        {
          do: 'emit',
          record: {
            type: 'stream_event',
            api_message_id: 'm-after',
            event: {
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'text_delta', text: 'fresh-after-compact' },
            },
          },
        },
        {
          do: 'emit',
          record: {
            type: 'system',
            subtype: 'task_started',
            task_id: 'task-1',
            description: 'background build',
          },
        },
        {
          do: 'emit',
          record: {
            type: 'system',
            subtype: 'task_updated',
            task_id: 'task-1',
            patch: { status: 'running', is_backgrounded: true },
          },
        },
        {
          do: 'emit',
          record: {
            type: 'system',
            subtype: 'task_progress',
            task_id: 'task-1',
            description: 'compiling',
            usage: { total_tokens: 500, tool_uses: 2, duration_ms: 1200 },
          },
        },
        {
          do: 'emit',
          record: {
            type: 'tool_progress',
            tool_use_id: 'tu-bg-1',
            tool_name: 'Bash',
            parent_tool_use_id: null,
            elapsed_time_seconds: 3.5,
          },
        },
        {
          do: 'emit',
          record: {
            type: 'system',
            subtype: 'api_retry',
            attempt: 1,
            max_retries: 3,
            retry_delay_ms: 1000,
            error_status: 429,
            error: 'rate_limit',
          },
        },
        {
          do: 'emit',
          record: {
            type: 'system',
            subtype: 'elicitation_complete',
            mcp_server_name: 'oauth-mcp',
            elicitation_id: 'el-1',
          },
        },
        {
          do: 'emit',
          record: {
            type: 'system',
            subtype: 'background_tasks_changed',
            tasks: [{ task_id: 'task-1', task_type: 'local_bash', description: 'build' }],
          },
        },
        {
          do: 'emit',
          record: {
            type: 'system',
            subtype: 'task_notification',
            task_id: 'task-1',
            status: 'completed',
            output_file: '/tmp/out.log',
            summary: 'ok',
          },
        },
        // Negative control: malformed runtime event fails closed to unhandled.
        {
          do: 'emit',
          record: {
            type: 'system',
            subtype: 'task_started',
            description: 'missing task_id',
          },
        },
        {
          do: 'emit',
          record: { type: 'result', subtype: 'success', is_error: false, result: 'done' },
        },
      ]);
      const profile = claudeProfile(root, 'claude-cli-events', {
        FAKE_ENGINE_SCENARIO: scenario,
      });
      const session = await claudeDriver(root).open({ profile, cwd: root });
      try {
        const deltas = await drainApproving(
          await session.startTurn({
            turnId: 't-cli-events',
            clientId: crypto.randomUUID(),
            input: [{ type: 'text', text: 'run' }],
          }),
        );
        for (const delta of deltas) ExecutorDeltaSchema.parse(delta);
        expect(deltas).toContainEqual({
          type: 'window',
          turnId: 't-cli-events',
          itemId: 'compact:cmp-1',
          raw: { source: 'claude', type: 'system/compact_boundary' },
          reset: 'context',
        });
        expect(projectExecutorDeltas(deltas)).toEqual([
          { type: 'text', text: 'fresh-after-compact' },
        ]);
        const unhandled = deltas.filter(
          (d) => d.type === 'error' && d.kind === 'unhandled',
        );
        expect(unhandled).toHaveLength(1);
        expect(unhandled[0]?.raw).toEqual({
          source: 'claude',
          type: 'system/task_started',
        });
      } finally {
        await session.close();
      }
    }));
});

describe('Claude assistant error fallback and SDKResultError', () => {
  test('maps synthetic assistant rate_limit, all 5 auth codes, all 7 non-auth codes, multi-block text, and nullable message fields', () => {
    const rateState = newClaudeTurnState('t-rate');
    expect(
      classifyClaudeRecord(
        {
          type: 'assistant',
          parent_tool_use_id: null,
          isApiErrorMessage: true,
          error: 'rate_limit',
          message: {
            id: 'msg-syn-1',
            model: '<synthetic>',
            content: [
              { type: 'text', text: "You've hit your weekly limit" },
              { type: 'text', text: 42 },
              { type: 'text', text: '  resets Thu 5am  ' },
            ],
          },
        },
        rateState,
      ),
    ).toEqual({ kind: 'deltas', deltas: [] });
    expect(rateState.primaryModel).toBeUndefined();
    const rateEnd = classifyClaudeRecord(
      { type: 'result', subtype: 'success', is_error: true, result: '   ' },
      rateState,
    );
    expect(rateEnd.kind).toBe('end');
    if (rateEnd.kind === 'end') {
      for (const delta of rateEnd.deltas) ExecutorDeltaSchema.parse(delta);
      expect(rateEnd.deltas).toContainEqual({
        type: 'error',
        turnId: 't-rate',
        itemId: 'failure',
        raw: { source: 'claude', type: 'result/success' },
        kind: 'rateLimited',
        message: "You've hit your weekly limit\nresets Thu 5am",
      });
    }

    const authCodes = [
      'authentication_failed',
      'oauth_org_not_allowed',
      'account_on_hold',
      'verification_required',
      'cloud_credential_error',
    ];
    for (const code of authCodes) {
      const state = newClaudeTurnState(`t-auth-${code}`);
      classifyClaudeRecord(
        {
          type: 'assistant',
          error: code,
          message: {
            id: null,
            model: null,
            content: [{ type: 'text', text: `Auth: ${code}` }],
          },
        },
        state,
      );
      const end = classifyClaudeRecord(
        { type: 'result', subtype: 'error_during_execution', is_error: true, errors: [] },
        state,
      );
      expect(end.kind).toBe('end');
      if (end.kind === 'end') {
        for (const delta of end.deltas) ExecutorDeltaSchema.parse(delta);
        expect(end.deltas).toContainEqual(
          expect.objectContaining({
            type: 'error',
            kind: 'authRequired',
            message: `Auth: ${code}`,
          }),
        );
      }
    }

    const otherCodes = [
      'billing_error',
      'overloaded',
      'invalid_request',
      'model_not_found',
      'server_error',
      'unknown',
      'max_output_tokens',
    ];
    for (const code of otherCodes) {
      const state = newClaudeTurnState(`t-other-${code}`);
      classifyClaudeRecord(
        {
          type: 'assistant',
          isApiErrorMessage: true,
          error: code,
          message: { content: `Fallback text for ${code}` },
        },
        state,
      );
      const end = classifyClaudeRecord(
        { type: 'result', subtype: 'error_during_execution', is_error: true },
        state,
      );
      expect(end.kind).toBe('end');
      if (end.kind === 'end') {
        for (const delta of end.deltas) ExecutorDeltaSchema.parse(delta);
        expect(end.deltas).toContainEqual(
          expect.objectContaining({
            type: 'error',
            kind: 'restartRecommended',
            message: `Fallback text for ${code}`,
          }),
        );
      }
    }

    // Nullable assistant.message.{id,model,content} parses cleanly; missing id falls back to "assistant" on tool_use.
    const nullMessageState = newClaudeTurnState('t-null-msg');
    expect(
      classifyClaudeRecord(
        {
          type: 'assistant',
          isApiErrorMessage: true,
          error: 'rate_limit',
          message: { id: null, model: null, content: null },
        },
        nullMessageState,
      ),
    ).toEqual({ kind: 'deltas', deltas: [] });
    expect(nullMessageState.assistantError).toEqual({ error: 'rate_limit' });

    const fallbackIdVerdict = classifyClaudeRecord(
      {
        type: 'assistant',
        message: {
          id: null,
          model: null,
          content: [{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: {} }],
        },
      },
      nullMessageState,
    );
    expect(fallbackIdVerdict).toEqual({
      kind: 'deltas',
      deltas: [
        {
          type: 'tool-call',
          turnId: 't-null-msg',
          itemId: 'assistant:0',
          raw: { source: 'claude', type: 'assistant/tool_use' },
          callId: 'toolu_1',
          toolName: 'Read',
          input: {},
        },
      ],
    });
  });

  test('enforces symmetric status precedence across result api_error_status/apiErrorStatus and assistant fallback', () => {
    const checkStatusPrecedence = (input: {
      assistant: Record<string, unknown>;
      result: Record<string, unknown>;
      expectedKind: 'rateLimited' | 'authRequired' | 'restartRecommended';
    }) => {
      const state = newClaudeTurnState('t-prec');
      classifyClaudeRecord(input.assistant, state);
      const end = classifyClaudeRecord(input.result, state);
      expect(end.kind).toBe('end');
      if (end.kind === 'end') {
        for (const delta of end.deltas) ExecutorDeltaSchema.parse(delta);
        expect(end.deltas).toContainEqual(
          expect.objectContaining({ type: 'error', kind: input.expectedKind }),
        );
      }
    };

    // result 429, 401, and 403 (snake_case & camelCase) override assistant.error.
    checkStatusPrecedence({
      assistant: {
        type: 'assistant',
        isApiErrorMessage: true,
        error: 'authentication_failed',
        message: { id: 'm1', content: [] },
      },
      result: {
        type: 'result',
        subtype: 'success',
        is_error: true,
        api_error_status: 429,
      },
      expectedKind: 'rateLimited',
    });
    checkStatusPrecedence({
      assistant: {
        type: 'assistant',
        isApiErrorMessage: true,
        error: 'rate_limit',
        message: { id: 'm1b', content: [] },
      },
      result: {
        type: 'result',
        subtype: 'success',
        is_error: true,
        api_error_status: 401,
      },
      expectedKind: 'authRequired',
    });
    checkStatusPrecedence({
      assistant: {
        type: 'assistant',
        isApiErrorMessage: true,
        error: 'rate_limit',
        message: { id: 'm1c', content: [] },
      },
      result: {
        type: 'result',
        subtype: 'success',
        is_error: true,
        apiErrorStatus: '403',
      },
      expectedKind: 'authRequired',
    });
    // Non-4xx on result (500, 200) never falls back to stale assistant.error or assistant status.
    checkStatusPrecedence({
      assistant: {
        type: 'assistant',
        isApiErrorMessage: true,
        error: 'rate_limit',
        apiErrorStatus: 429,
        message: { id: 'm2', content: [] },
      },
      result: {
        type: 'result',
        subtype: 'success',
        is_error: true,
        api_error_status: 500,
      },
      expectedKind: 'restartRecommended',
    });
    checkStatusPrecedence({
      assistant: {
        type: 'assistant',
        isApiErrorMessage: true,
        error: 'rate_limit',
        message: { id: 'm2b', content: [] },
      },
      result: {
        type: 'result',
        subtype: 'success',
        is_error: true,
        api_error_status: 200,
      },
      expectedKind: 'restartRecommended',
    });
    // Matching or unpaired 400 consults assistant.error; conflicting 400 vs 429 returns restartRecommended.
    checkStatusPrecedence({
      assistant: {
        type: 'assistant',
        isApiErrorMessage: true,
        error: 'account_on_hold',
        message: { id: 'm3', content: [] },
      },
      result: {
        type: 'result',
        subtype: 'success',
        is_error: true,
        api_error_status: 400,
      },
      expectedKind: 'authRequired',
    });
    checkStatusPrecedence({
      assistant: {
        type: 'assistant',
        isApiErrorMessage: true,
        apiErrorStatus: 400,
        error: 'account_on_hold',
        message: { id: 'm3b', content: [] },
      },
      result: {
        type: 'result',
        subtype: 'success',
        is_error: true,
        api_error_status: 400,
      },
      expectedKind: 'authRequired',
    });
    checkStatusPrecedence({
      assistant: {
        type: 'assistant',
        isApiErrorMessage: true,
        error: 'rate_limit',
        apiErrorStatus: 429,
        message: { id: 'm4', content: [] },
      },
      result: {
        type: 'result',
        subtype: 'success',
        is_error: true,
        api_error_status: 400,
      },
      expectedKind: 'restartRecommended',
    });
    // Absent/blank result status applies the same status rule symmetrically to assistant.apiErrorStatus.
    checkStatusPrecedence({
      assistant: {
        type: 'assistant',
        isApiErrorMessage: true,
        api_error_status: '429',
        message: { id: 'm5', content: [] },
      },
      result: {
        type: 'result',
        subtype: 'success',
        is_error: true,
        api_error_status: '   ',
      },
      expectedKind: 'rateLimited',
    });
    checkStatusPrecedence({
      assistant: {
        type: 'assistant',
        isApiErrorMessage: true,
        apiErrorStatus: 401,
        message: { id: 'm6', content: [] },
      },
      result: { type: 'result', subtype: 'success', is_error: true },
      expectedKind: 'authRequired',
    });
    checkStatusPrecedence({
      assistant: {
        type: 'assistant',
        isApiErrorMessage: true,
        apiErrorStatus: 403,
        message: { id: 'm6b', content: [] },
      },
      result: { type: 'result', subtype: 'success', is_error: true },
      expectedKind: 'authRequired',
    });
    checkStatusPrecedence({
      assistant: {
        type: 'assistant',
        isApiErrorMessage: true,
        apiErrorStatus: 500,
        error: 'rate_limit',
        message: { id: 'm7', content: [] },
      },
      result: { type: 'result', subtype: 'success', is_error: true },
      expectedKind: 'restartRecommended',
    });
  });

  test('resolves SDKResultError message precedence (result > errors > assistant > default), malformed errors, and interrupt suppression', () => {
    // When result.result, result.errors, and assistantError.message are all non-empty, result.result wins.
    const allThreeState = newClaudeTurnState('t-all-three');
    classifyClaudeRecord(
      {
        type: 'assistant',
        isApiErrorMessage: true,
        message: { content: [{ type: 'text', text: 'assistant fallback' }] },
      },
      allThreeState,
    );
    const allThreeEnd = classifyClaudeRecord(
      {
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        result: '  primary result message  ',
        errors: ['errors array message'],
      },
      allThreeState,
    );
    expect(allThreeEnd.kind).toBe('end');
    if (allThreeEnd.kind === 'end') {
      for (const delta of allThreeEnd.deltas) ExecutorDeltaSchema.parse(delta);
      expect(allThreeEnd.deltas).toContainEqual(
        expect.objectContaining({
          type: 'error',
          message: 'primary result message',
        }),
      );
    }

    // All 4 SDKResultError subtypes join non-empty strings from mixed errors[] over assistant fallback.
    for (const subtype of [
      'error_during_execution',
      'error_max_turns',
      'error_max_budget_usd',
      'error_max_structured_output_retries',
    ]) {
      const state = newClaudeTurnState(`t-err-${subtype}`);
      classifyClaudeRecord(
        {
          type: 'assistant',
          isApiErrorMessage: true,
          message: { content: [{ type: 'text', text: 'assistant fallback' }] },
        },
        state,
      );
      const end = classifyClaudeRecord(
        {
          type: 'result',
          subtype,
          is_error: true,
          result: null,
          errors: [null, 42, { msg: 'x' }, '  first reason ', '', '   ', 'second reason'],
        },
        state,
      );
      expect(end.kind).toBe('end');
      if (end.kind === 'end') {
        for (const delta of end.deltas) ExecutorDeltaSchema.parse(delta);
        expect(end.deltas).toContainEqual(
          expect.objectContaining({
            type: 'error',
            kind: 'restartRecommended',
            message: 'first reason; second reason',
          }),
        );
      }
    }

    // Non-array errors preserves turn-end and falls back to default message.
    const nonArrayState = newClaudeTurnState('t-non-array');
    const nonArrayEnd = classifyClaudeRecord(
      {
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        result: null,
        errors: 'unexpected-non-array',
      },
      nonArrayState,
    );
    expect(nonArrayEnd.kind).toBe('end');
    if (nonArrayEnd.kind === 'end') {
      for (const delta of nonArrayEnd.deltas) ExecutorDeltaSchema.parse(delta);
      expect(nonArrayEnd.deltas).toContainEqual(
        expect.objectContaining({
          type: 'error',
          message: 'Claude ended the turn with error_during_execution',
        }),
      );
    }

    // Interrupted turn suppresses error delta even with synthetic assistant error and errors[].
    const interruptedState = newClaudeTurnState('t-int');
    classifyClaudeRecord(
      {
        type: 'assistant',
        isApiErrorMessage: true,
        error: 'rate_limit',
        message: { id: 'm-int', content: [{ type: 'text', text: 'limit' }] },
      },
      interruptedState,
    );
    interruptedState.interruptRequested = true;
    const interruptedEnd = classifyClaudeRecord(
      {
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        errors: ['aborted'],
      },
      interruptedState,
    );
    expect(interruptedEnd.kind).toBe('end');
    if (interruptedEnd.kind === 'end') {
      expect(interruptedEnd.outcome).toBe('interrupted');
      expect(interruptedEnd.deltas.some((delta) => delta.type === 'error')).toBe(false);
    }
  });

  test('isolates subagents, suppresses tool_use on synthetic errors, protects primaryModel, and clears stale errors on recovery', () => {
    // Empty synthetic clears stale error instead of retaining earlier fields.
    const driftState = newClaudeTurnState('t-drift');
    classifyClaudeRecord(
      {
        type: 'assistant',
        isApiErrorMessage: true,
        error: 'rate_limit',
        message: { content: [{ type: 'text', text: 'initial limit' }] },
      },
      driftState,
    );
    classifyClaudeRecord(
      { type: 'assistant', isApiErrorMessage: true, message: { content: [] } },
      driftState,
    );
    expect(driftState.assistantError).toBeUndefined();

    // Normal assistant sets primaryModel, clears stale error, and never leaks into failure text.
    const normalState = newClaudeTurnState('t-normal');
    classifyClaudeRecord(
      {
        type: 'assistant',
        isApiErrorMessage: true,
        error: 'rate_limit',
        message: { id: 'm-syn', content: [{ type: 'text', text: 'transient limit' }] },
      },
      normalState,
    );
    classifyClaudeRecord(
      {
        type: 'assistant',
        isApiErrorMessage: null,
        error: null,
        message: {
          id: 'm-ok',
          model: 'claude-sonnet-4-6',
          content: [{ type: 'text', text: 'Normal assistant text that must never leak' }],
        },
      },
      normalState,
    );
    expect(normalState.assistantError).toBeUndefined();
    expect(normalState.primaryModel).toBe('claude-sonnet-4-6');

    // Subsequent synthetic assistant (top-level or subagent) suppresses tool_use and preserves existing primaryModel.
    expect(
      classifyClaudeRecord(
        {
          type: 'assistant',
          parent_tool_use_id: null,
          isApiErrorMessage: true,
          error: 'rate_limit',
          message: {
            id: 'm-syn-tool',
            model: '<synthetic>',
            content: [
              {
                type: 'tool_use',
                id: 'toolu_top_syn',
                name: 'Bash',
                input: { command: 'ls' },
              },
            ],
          },
        },
        normalState,
      ),
    ).toEqual({ kind: 'deltas', deltas: [] });
    expect(normalState.primaryModel).toBe('claude-sonnet-4-6');
    expect(normalState.toolNames.has('toolu_top_syn')).toBe(false);

    // Clear with normal assistant again, then verify error_max_turns uses default message.
    classifyClaudeRecord(
      {
        type: 'assistant',
        message: { id: 'm-ok-2', model: 'claude-sonnet-4-6', content: [] },
      },
      normalState,
    );
    const normalEnd = classifyClaudeRecord(
      { type: 'result', subtype: 'error_max_turns', is_error: true },
      normalState,
    );
    expect(normalEnd.kind).toBe('end');
    if (normalEnd.kind === 'end') {
      for (const delta of normalEnd.deltas) ExecutorDeltaSchema.parse(delta);
      expect(normalEnd.deltas).toContainEqual(
        expect.objectContaining({
          type: 'error',
          kind: 'restartRecommended',
          message: 'Claude ended the turn with error_max_turns',
        }),
      );
    }

    // Bidirectional subagent isolation + subagent synthetic tool_use suppression.
    const subState = newClaudeTurnState('t-sub');
    expect(
      classifyClaudeRecord(
        {
          type: 'assistant',
          parent_tool_use_id: 'toolu_sub_1',
          isApiErrorMessage: true,
          error: 'rate_limit',
          message: {
            id: 'm-sub-err',
            content: [
              { type: 'text', text: 'subagent error' },
              { type: 'tool_use', id: 'toolu_sub_syn', name: 'Bash', input: {} },
            ],
          },
        },
        subState,
      ),
    ).toEqual({ kind: 'deltas', deltas: [] });
    expect(subState.assistantError).toBeUndefined();
    expect(subState.toolNames.has('toolu_sub_syn')).toBe(false);

    classifyClaudeRecord(
      {
        type: 'assistant',
        parent_tool_use_id: null,
        isApiErrorMessage: true,
        error: 'rate_limit',
        message: { id: 'm-root-err', content: [{ type: 'text', text: 'root error' }] },
      },
      subState,
    );
    classifyClaudeRecord(
      {
        type: 'assistant',
        parent_tool_use_id: 'toolu_sub_1',
        message: { id: 'm-sub-ok', content: [{ type: 'text', text: 'subagent ok' }] },
      },
      subState,
    );
    expect(subState.assistantError).toEqual({
      error: 'rate_limit',
      message: 'root error',
    });
  });

  test('enforces individual DoS bounds on parts, inspected items, code length, and multi-MB whitespace inputs', () => {
    // 1. MAX_ERROR_PARTS = 64 caps joined entries even when strings are short.
    const partsState = newClaudeTurnState('t-parts');
    const hundredErrors = Array.from({ length: 100 }, (_, idx) => `p${idx}`);
    const partsEnd = classifyClaudeRecord(
      {
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        errors: hundredErrors,
      },
      partsState,
    );
    expect(partsEnd.kind).toBe('end');
    if (partsEnd.kind === 'end') {
      const errorDelta = partsEnd.deltas.find((delta) => delta.type === 'error');
      expect(errorDelta?.type).toBe('error');
      if (errorDelta?.type === 'error') {
        expect(errorDelta.message.split('; ')).toHaveLength(64);
        expect(errorDelta.message.startsWith('p0; p1;')).toBe(true);
        expect(errorDelta.message.endsWith('; p63')).toBe(true);
      }
    }

    // 2. MAX_INSPECTED_ERROR_ITEMS = 1_024: item at index 1023 is reached; item at index 1024 is skipped.
    const reachEnd = classifyClaudeRecord(
      {
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        errors: [...Array.from({ length: 1_023 }, () => ''), 'at-1023'],
      },
      newClaudeTurnState('t-1023'),
    );
    expect(reachEnd.kind).toBe('end');
    if (reachEnd.kind === 'end') {
      expect(reachEnd.deltas).toContainEqual(
        expect.objectContaining({ type: 'error', message: 'at-1023' }),
      );
    }
    const skipEnd = classifyClaudeRecord(
      {
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        errors: [...Array.from({ length: 1_024 }, () => ''), 'at-1024'],
      },
      newClaudeTurnState('t-1024'),
    );
    expect(skipEnd.kind).toBe('end');
    if (skipEnd.kind === 'end') {
      expect(skipEnd.deltas).toContainEqual(
        expect.objectContaining({
          type: 'error',
          message: 'Claude ended the turn with error_during_execution',
        }),
      );
    }

    // 3. MAX_ERROR_CODE_CHARS = 128 caps synthetic assistant.error.
    const codeState = newClaudeTurnState('t-code');
    classifyClaudeRecord(
      {
        type: 'assistant',
        isApiErrorMessage: true,
        error: `  ${'e'.repeat(250)}  `,
        message: { content: [] },
      },
      codeState,
    );
    expect(codeState.assistantError?.error).toBe('e'.repeat(128));

    // 4. Multi-MB trailing/leading whitespace strings and 1_024 x 1MB whitespace arrays stay bounded and fast.
    const trailingResult = `hello${' '.repeat(2_000_000)}`;
    const leadingResult = ` ${'x'.repeat(2_000_000)}`;
    const oneMbSpaces = ' '.repeat(1_000_000);
    const blankErrors = Array.from({ length: 1_024 }, () => oneMbSpaces);
    const startMs = performance.now();
    const trailingEnd = classifyClaudeRecord(
      {
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        result: trailingResult,
      },
      newClaudeTurnState('t-trail'),
    );
    const leadingEnd = classifyClaudeRecord(
      {
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        result: leadingResult,
      },
      newClaudeTurnState('t-lead'),
    );
    const blankArrayEnd = classifyClaudeRecord(
      {
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        errors: blankErrors,
      },
      newClaudeTurnState('t-blank-arr'),
    );
    const elapsedMs = performance.now() - startMs;
    expect(elapsedMs).toBeLessThan(100);

    if (trailingEnd.kind === 'end') {
      expect(trailingEnd.deltas).toContainEqual(
        expect.objectContaining({ type: 'error', message: 'hello' }),
      );
    }
    if (leadingEnd.kind === 'end') {
      const errorDelta = leadingEnd.deltas.find((delta) => delta.type === 'error');
      expect(errorDelta?.type).toBe('error');
      if (errorDelta?.type === 'error') {
        expect(errorDelta.message).toBe('x'.repeat(16_384));
      }
    }
    if (blankArrayEnd.kind === 'end') {
      expect(blankArrayEnd.deltas).toContainEqual(
        expect.objectContaining({
          type: 'error',
          message: 'Claude ended the turn with error_during_execution',
        }),
      );
    }
  });

  test('Claude CLI driver preserves rateLimited and SDKResultError errors end to end', () =>
    inScratch('claude-cli-assistant-error-fallback', async (root) => {
      const scenario = await writeScenario(root, [
        { do: 'expect', type: 'user' },
        {
          do: 'emit',
          record: {
            type: 'assistant',
            parent_tool_use_id: null,
            isApiErrorMessage: true,
            error: 'rate_limit',
            message: {
              id: 'msg-cli-limit',
              model: '<synthetic>',
              content: [{ type: 'text', text: 'Weekly plan limit reached' }],
            },
          },
        },
        {
          do: 'emit',
          record: { type: 'result', subtype: 'success', is_error: true },
        },
        { do: 'expect', type: 'user' },
        {
          do: 'emit',
          record: {
            type: 'result',
            subtype: 'error_during_execution',
            is_error: true,
            errors: ['execution failed', 'disk full'],
          },
        },
      ]);
      const profile = claudeProfile(root, 'claude-cli-fallback', {
        FAKE_ENGINE_SCENARIO: scenario,
      });
      const session = await claudeDriver(root).open({ profile, cwd: root });
      try {
        const first = await drainApproving(
          await session.startTurn({
            turnId: 't-cli-rate',
            clientId: crypto.randomUUID(),
            input: [{ type: 'text', text: 'first' }],
          }),
        );
        for (const delta of first) ExecutorDeltaSchema.parse(delta);
        expect(first).toContainEqual({
          type: 'error',
          turnId: 't-cli-rate',
          itemId: 'failure',
          raw: { source: 'claude', type: 'result/success' },
          kind: 'rateLimited',
          message: 'Weekly plan limit reached',
        });

        const second = await drainApproving(
          await session.startTurn({
            turnId: 't-cli-errors',
            clientId: crypto.randomUUID(),
            input: [{ type: 'text', text: 'second' }],
          }),
        );
        for (const delta of second) ExecutorDeltaSchema.parse(delta);
        expect(second).toContainEqual({
          type: 'error',
          turnId: 't-cli-errors',
          itemId: 'failure',
          raw: { source: 'claude', type: 'result/error_during_execution' },
          kind: 'restartRecommended',
          message: 'execution failed; disk full',
        });
      } finally {
        await session.close();
      }
    }));
});
