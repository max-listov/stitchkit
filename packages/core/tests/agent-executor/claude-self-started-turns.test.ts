/**
 * Regression tests for autonomous (self-started) Claude turns and UUID-based turn attribution:
 * background Bash/subagent `task_notification` wakes, Monitor/timer wakes without
 * `task_notification`, nested subagent child frames between turns, `startTurn()` refusal during
 * an active self-started turn, racing `startTurn()` queued behind a wake turn (matched by prompt
 * UUID rather than arrival order), `canUseTool` / `interrupt()` / `steerTurn()` on self-started
 * turns, observer error containment, and clean teardown on close / crash / lifecycle cancel.
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { ExecutorDelta } from '../../src/entrypoints/agent-executor';
import {
  type ClaudeRuntimeEvent,
  type ClaudeSdkPermissionRequestMeta,
  type ClaudeSdkQuery,
  type ClaudeSdkTurnStarted,
  ClaudeSdkTurnStartReasonSchema,
  type ClaudeSdkTurnUsage,
  createClaudeSdkDriver,
} from '../../src/entrypoints/agent-executor/claude-sdk';
import { createFakeClaudeSdkQuery } from '../../src/entrypoints/agent-executor/testing/claude-sdk';
import { ambientIn, inScratch } from '../support/engine-driver-harness';

function sdkProfile(root: string) {
  return {
    profileId: 'self-started-prof',
    engine: 'claude-sdk' as const,
    home: `${root}/home`,
  };
}

async function drain(turn: {
  deltas: AsyncIterable<ExecutorDelta>;
}): Promise<ExecutorDelta[]> {
  const out: ExecutorDelta[] = [];
  for await (const delta of turn.deltas) out.push(delta);
  return out;
}

function collectText(deltas: readonly ExecutorDelta[]): string {
  return deltas
    .filter((d): d is Extract<ExecutorDelta, { type: 'text' }> => d.type === 'text')
    .map((d) => d.text)
    .join('');
}

function textTurn(turnId: string, text: string, clientId: string = randomUUID()) {
  return {
    turnId,
    clientId,
    input: [{ type: 'text' as const, text }],
  };
}

function makeTextStream(
  apiMessageId: string,
  chunks: readonly string[],
  extra?: Record<string, unknown>,
) {
  return [
    {
      type: 'stream_event',
      api_message_id: apiMessageId,
      parent_tool_use_id: null,
      event: { type: 'message_start', message: { id: apiMessageId } },
      ...extra,
    },
    ...chunks.map((text) => ({
      type: 'stream_event',
      api_message_id: apiMessageId,
      parent_tool_use_id: null,
      event: {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text },
      },
    })),
    {
      type: 'assistant',
      parent_tool_use_id: null,
      message: {
        id: apiMessageId,
        model: 'claude-sonnet-4-6',
        content: [{ type: 'text', text: chunks.join('') }],
      },
      ...extra,
    },
    {
      type: 'stream_event',
      api_message_id: apiMessageId,
      parent_tool_use_id: null,
      event: { type: 'message_stop' },
    },
  ];
}

describe('Claude SDK self-started turns and UUID attribution', () => {
  test('delivers a background task wake turn via onTurnStarted with deltas, usage, turn-end, and capabilities', () =>
    inScratch('sdk-bg-task-wake', async (root) => {
      expect(ClaudeSdkTurnStartReasonSchema.parse('task-notification')).toBe(
        'task-notification',
      );
      expect(ClaudeSdkTurnStartReasonSchema.parse('autonomous')).toBe('autonomous');
      expect(ClaudeSdkTurnStartReasonSchema.safeParse('other').success).toBe(false);

      const events: ClaudeRuntimeEvent[] = [];
      const usages: ClaudeSdkTurnUsage[] = [];
      const startedTurns: ClaudeSdkTurnStarted[] = [];
      const wakeStarted = Promise.withResolvers<ClaudeSdkTurnStarted>();
      const releaseWake = Promise.withResolvers<void>();

      const query: ClaudeSdkQuery = ({ prompt }) => {
        async function* run(): AsyncGenerator<unknown> {
          const iterator = prompt[Symbol.asyncIterator]();
          const first = await iterator.next();
          if (first.done) return;
          const m1 = first.value;
          yield {
            type: 'system',
            subtype: 'init',
            session_id: m1.session_id,
            model: 'claude-sonnet-4-6',
          };
          yield {
            type: 'system',
            subtype: 'task_started',
            task_id: 'bdqirlcyw',
            task_type: 'local_bash',
            description: 'sleep 8 && echo BG_DONE',
          };
          for (const frame of makeTextStream('msg_turn1', ['STARTED'], {
            user_message_uuid: m1.uuid,
            user_message_uuids: [m1.uuid],
          })) {
            yield frame;
          }
          yield {
            type: 'result',
            subtype: 'success',
            is_error: false,
            num_turns: 2,
            terminal_reason: 'completed',
            result: 'STARTED',
            user_message_uuid: m1.uuid,
            user_message_uuids: [m1.uuid],
            usage: { input_tokens: 100, output_tokens: 10 },
            total_cost_usd: 0.01,
            modelUsage: {
              'claude-sonnet-4-6': {
                inputTokens: 100,
                outputTokens: 10,
                costUSD: 0.01,
              },
            },
          };

          await releaseWake.promise;
          // Real Claude background task wake after Turn 1 ended:
          yield {
            type: 'system',
            subtype: 'background_tasks_changed',
            tasks: [],
          };
          yield {
            type: 'system',
            subtype: 'task_updated',
            task_id: 'bdqirlcyw',
            patch: { status: 'completed' },
          };
          yield {
            type: 'system',
            subtype: 'task_notification',
            task_id: 'bdqirlcyw',
            status: 'completed',
            summary: 'Background command finished',
          };
          yield {
            type: 'system',
            subtype: 'init',
            session_id: m1.session_id,
            model: 'claude-sonnet-4-6',
          };
          yield { type: 'system', subtype: 'status', status: 'requesting' };
          for (const frame of makeTextStream('msg_wake1', ['WAKE_', 'DONE'])) {
            yield frame;
          }
          yield {
            type: 'result',
            subtype: 'success',
            is_error: false,
            num_turns: 1,
            terminal_reason: 'completed',
            origin: { kind: 'task-notification' },
            result: 'WAKE_DONE',
            usage: { input_tokens: 40, output_tokens: 5 },
            total_cost_usd: 0.015,
            modelUsage: {
              'claude-sonnet-4-6': {
                inputTokens: 140,
                outputTokens: 15,
                costUSD: 0.015,
              },
            },
          };

          const second = await iterator.next();
          if (second.done) return;
          const m2 = second.value;
          yield {
            type: 'command_lifecycle',
            command_uuid: m2.uuid,
            state: 'started',
          };
          for (const frame of makeTextStream('msg_turn2', ['USER_REPLY'], {
            user_message_uuid: m2.uuid,
            user_message_uuids: [m2.uuid],
          })) {
            yield frame;
          }
          yield {
            type: 'result',
            subtype: 'success',
            is_error: false,
            num_turns: 1,
            terminal_reason: 'completed',
            result: 'USER_REPLY',
            user_message_uuid: m2.uuid,
            user_message_uuids: [m2.uuid],
            usage: { input_tokens: 20, output_tokens: 4 },
            total_cost_usd: 0.018,
            modelUsage: {
              'claude-sonnet-4-6': {
                inputTokens: 160,
                outputTokens: 19,
                costUSD: 0.018,
              },
            },
          };
        }
        return {
          [Symbol.asyncIterator]: () => run(),
          interrupt: async () => undefined,
        };
      };

      const driverWithoutEvent = createClaudeSdkDriver({
        query,
        sdkVersion: '0.3.346',
        ambient: ambientIn(root),
        onTurnStarted: () => undefined,
      });
      expect(driverWithoutEvent.capabilities.backgroundWorkOutlivesTurn).toBe(true);

      const driver = createClaudeSdkDriver({
        query,
        sdkVersion: '0.3.346',
        ambient: ambientIn(root),
        onEvent: (event) => events.push(event),
        onTurnUsage: (usage) => usages.push(usage),
        onTurnStarted: (started) => {
          startedTurns.push(started);
          wakeStarted.resolve(started);
        },
      });
      const session = await driver.open({ profile: sdkProfile(root), cwd: root });
      try {
        const t1 = await session.startTurn(textTurn('turn-1', 'run sleep 8 in bg'));
        const t1Deltas = await drain(t1);
        expect(collectText(t1Deltas)).toBe('STARTED');
        expect(startedTurns).toHaveLength(0);

        releaseWake.resolve();
        const wake = await wakeStarted.promise;
        expect(wake.nativeThreadId).toBe(session.nativeThreadId);
        expect(wake.reason).toBe('task-notification');
        expect(wake.taskNotifications?.map((n) => n.taskId)).toEqual(['bdqirlcyw']);

        const wakeDeltas = await drain(wake.turn);
        expect(collectText(wakeDeltas)).toBe('WAKE_DONE');
        expect(wakeDeltas.every((d) => d.turnId === wake.turnId)).toBe(true);
        expect(wakeDeltas.at(-1)).toMatchObject({
          type: 'turn-end',
          turnId: wake.turnId,
          outcome: 'completed',
        });

        const t2 = await session.startTurn(textTurn('turn-2', 'USER_REPLY'));
        const t2Deltas = await drain(t2);
        expect(collectText(t2Deltas)).toBe('USER_REPLY');

        expect(startedTurns).toHaveLength(1);
        expect(events.some((e) => e.type === 'task_notification')).toBe(true);
        expect(usages.map((u) => u.turnId)).toEqual(['turn-1', wake.turnId, 'turn-2']);
        expect(usages[1]?.modelUsageDelta?.['claude-sonnet-4-6']).toMatchObject({
          inputTokens: 40,
          outputTokens: 5,
        });
      } finally {
        await session.close();
      }
    }));

  test('ignores between-turn background subagent child frames and opens one autonomous turn for the root wake', () =>
    inScratch('sdk-nested-subagent-wake', async (root) => {
      const startedTurns: ClaudeSdkTurnStarted[] = [];
      const rootWake = Promise.withResolvers<ClaudeSdkTurnStarted>();
      const releaseSubagent = Promise.withResolvers<void>();

      const query: ClaudeSdkQuery = ({ prompt }) => {
        async function* run(): AsyncGenerator<unknown> {
          const iterator = prompt[Symbol.asyncIterator]();
          const first = await iterator.next();
          if (first.done) return;
          const m1 = first.value;
          for (const frame of makeTextStream('msg_root1', ['ROOT_STARTED'], {
            user_message_uuid: m1.uuid,
            user_message_uuids: [m1.uuid],
          })) {
            yield frame;
          }
          yield {
            type: 'result',
            subtype: 'success',
            is_error: false,
            num_turns: 2,
            result: 'ROOT_STARTED',
            user_message_uuid: m1.uuid,
            user_message_uuids: [m1.uuid],
          };

          await releaseSubagent.promise;
          // Real Claude nested subagent frames while root is idle (parent_tool_use_id != null):
          yield {
            type: 'assistant',
            parent_tool_use_id: 'toolu_child',
            message: {
              id: 'msg_child_1',
              model: 'claude-sonnet-4-6',
              content: [
                { type: 'tool_use', id: 'toolu_grand', name: 'Agent', input: {} },
              ],
            },
          };
          yield {
            type: 'user',
            parent_tool_use_id: 'toolu_child',
            message: {
              content: [
                { type: 'tool_result', tool_use_id: 'toolu_grand', content: 'launched' },
              ],
            },
          };
          yield {
            type: 'assistant',
            parent_tool_use_id: 'toolu_grand',
            message: {
              id: 'msg_grand_1',
              model: 'claude-sonnet-4-6',
              content: [{ type: 'text', text: 'GRANDCHILD_DONE' }],
            },
          };
          yield {
            type: 'system',
            subtype: 'task_notification',
            task_id: 'bz_owned',
            owned_by_subagent: true,
            status: 'completed',
            summary: 'Subagent bash finished',
          };
          // Empty zero-turn task-notification lifecycle result must not open a turn.
          yield {
            type: 'result',
            subtype: 'success',
            is_error: false,
            num_turns: 0,
            terminal_reason: 'completed',
            origin: { kind: 'task-notification' },
            result: '',
          };
          // Root subagent finishes and wakes root:
          yield {
            type: 'system',
            subtype: 'task_notification',
            task_id: 'a5d7d869',
            status: 'completed',
            summary: 'Child agent completed',
          };
          yield { type: 'system', subtype: 'init', session_id: m1.session_id };
          yield { type: 'system', subtype: 'status', status: 'requesting' };
          for (const frame of makeTextStream('msg_root_wake', ['ROOT_WAKE_DONE'])) {
            yield frame;
          }
          yield {
            type: 'result',
            subtype: 'success',
            is_error: false,
            num_turns: 1,
            origin: { kind: 'task-notification' },
            result: 'ROOT_WAKE_DONE',
          };
          await new Promise<never>(() => undefined);
        }
        return {
          [Symbol.asyncIterator]: () => run(),
          interrupt: async () => undefined,
        };
      };

      const driver = createClaudeSdkDriver({
        query,
        sdkVersion: '0.3.346',
        ambient: ambientIn(root),
        onTurnStarted: (started) => {
          startedTurns.push(started);
          rootWake.resolve(started);
        },
      });
      const session = await driver.open({ profile: sdkProfile(root), cwd: root });
      try {
        const t1 = await session.startTurn(textTurn('t1', 'spawn nested subagents'));
        expect(collectText(await drain(t1))).toBe('ROOT_STARTED');

        releaseSubagent.resolve();
        const wake = await rootWake.promise;
        const wakeDeltas = await drain(wake.turn);
        expect(startedTurns).toHaveLength(1);
        expect(wake.reason).toBe('task-notification');
        expect(wake.taskNotifications?.map((n) => n.taskId)).toEqual(['a5d7d869']);
        expect(collectText(wakeDeltas)).toBe('ROOT_WAKE_DONE');
      } finally {
        await session.close();
      }
    }));

  test('delivers Monitor and timer wakes without task_notification and routes canUseTool permissions through turn.respond', () =>
    inScratch('sdk-autonomous-monitor-perm', async (root) => {
      const permissionMetas: ClaudeSdkPermissionRequestMeta[] = [];
      const wakeStarted = Promise.withResolvers<ClaudeSdkTurnStarted>();
      const releaseTimerWake = Promise.withResolvers<void>();
      let permissionDecision: unknown;

      const query: ClaudeSdkQuery = ({ prompt, options }) => {
        async function* run(): AsyncGenerator<unknown> {
          const iterator = prompt[Symbol.asyncIterator]();
          const first = await iterator.next();
          if (first.done) return;
          const m1 = first.value;
          for (const frame of makeTextStream('msg_m1', ['STARTED'], {
            user_message_uuid: m1.uuid,
            user_message_uuids: [m1.uuid],
          })) {
            yield frame;
          }
          yield {
            type: 'result',
            subtype: 'success',
            is_error: false,
            num_turns: 1,
            result: 'STARTED',
            user_message_uuid: m1.uuid,
            user_message_uuids: [m1.uuid],
          };

          await releaseTimerWake.promise;
          // No task_notification precedes this Monitor / timer wake:
          yield { type: 'system', subtype: 'init', session_id: m1.session_id };
          yield { type: 'system', subtype: 'status', status: 'requesting' };
          yield {
            type: 'stream_event',
            api_message_id: 'msg_timer',
            parent_tool_use_id: null,
            event: { type: 'message_start', message: { id: 'msg_timer' } },
          };
          yield {
            type: 'assistant',
            parent_tool_use_id: null,
            message: {
              id: 'msg_timer',
              model: 'claude-sonnet-4-6',
              content: [
                {
                  type: 'tool_use',
                  id: 'toolu_check',
                  name: 'Bash',
                  input: { command: 'echo ok' },
                },
              ],
            },
          };
          permissionDecision = await options?.canUseTool?.(
            'Bash',
            { command: 'echo ok' },
            {
              signal: new AbortController().signal,
              toolUseID: 'toolu_check',
              requestId: 'req_check',
              decisionReason: 'autonomous check',
            },
          );
          yield {
            type: 'user',
            parent_tool_use_id: null,
            message: {
              content: [
                { type: 'tool_result', tool_use_id: 'toolu_check', content: 'ok' },
              ],
            },
          };
          for (const frame of makeTextStream('msg_timer_done', ['MONITOR_OK'])) {
            yield frame;
          }
          yield {
            type: 'result',
            subtype: 'success',
            is_error: false,
            num_turns: 2,
            result: 'MONITOR_OK',
          };
          await new Promise<never>(() => undefined);
        }
        return {
          [Symbol.asyncIterator]: () => run(),
          interrupt: async () => undefined,
        };
      };

      const driver = createClaudeSdkDriver({
        query,
        sdkVersion: '0.3.346',
        ambient: ambientIn(root),
        onPermissionRequest: (meta) => permissionMetas.push(meta),
        onTurnStarted: (started) => wakeStarted.resolve(started),
      });
      const session = await driver.open({ profile: sdkProfile(root), cwd: root });
      try {
        const t1 = await session.startTurn(textTurn('t1', 'start monitor'));
        expect(collectText(await drain(t1))).toBe('STARTED');

        releaseTimerWake.resolve();
        const wake = await wakeStarted.promise;
        expect(wake.reason).toBe('autonomous');
        expect(wake.taskNotifications).toBeUndefined();

        const deltas: ExecutorDelta[] = [];
        for await (const delta of wake.turn.deltas) {
          deltas.push(delta);
          if (delta.type === 'request') {
            await wake.turn.respond(delta.interactionId, {
              kind: 'approve',
              scope: 'once',
            });
          }
        }
        expect(permissionDecision).toMatchObject({ behavior: 'allow' });
        expect(permissionMetas).toHaveLength(1);
        expect(permissionMetas[0]?.turnId).toBe(wake.turnId);
        expect(collectText(deltas)).toBe('MONITOR_OK');
        expect(deltas.at(-1)).toMatchObject({
          type: 'turn-end',
          turnId: wake.turnId,
          outcome: 'completed',
        });
      } finally {
        await session.close();
      }
    }));

  test('refuses startTurn while a self-started turn is streaming and accepts it once the self-started turn finishes', () =>
    inScratch('sdk-start-turn-during-wake', async (root) => {
      const wakeStarted = Promise.withResolvers<ClaudeSdkTurnStarted>();
      const wakeMidway = Promise.withResolvers<void>();
      const releaseRest = Promise.withResolvers<void>();
      const releaseWake = Promise.withResolvers<void>();

      const query: ClaudeSdkQuery = ({ prompt }) => {
        async function* run(): AsyncGenerator<unknown> {
          const iterator = prompt[Symbol.asyncIterator]();
          const first = await iterator.next();
          if (first.done) return;
          const m1 = first.value;
          for (const frame of makeTextStream('msg_1', ['STARTED'], {
            user_message_uuid: m1.uuid,
            user_message_uuids: [m1.uuid],
          })) {
            yield frame;
          }
          yield {
            type: 'result',
            subtype: 'success',
            is_error: false,
            num_turns: 1,
            result: 'STARTED',
            user_message_uuid: m1.uuid,
            user_message_uuids: [m1.uuid],
          };

          await releaseWake.promise;
          yield {
            type: 'system',
            subtype: 'task_notification',
            task_id: 'bg_count',
            status: 'completed',
            summary: 'bg done',
          };
          yield {
            type: 'stream_event',
            api_message_id: 'msg_count',
            parent_tool_use_id: null,
            event: { type: 'message_start', message: { id: 'msg_count' } },
          };
          yield {
            type: 'stream_event',
            api_message_id: 'msg_count',
            parent_tool_use_id: null,
            event: {
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'text_delta', text: '1..93 ' },
            },
          };
          wakeMidway.resolve();
          await releaseRest.promise;
          yield {
            type: 'stream_event',
            api_message_id: 'msg_count',
            parent_tool_use_id: null,
            event: {
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'text_delta', text: '94..120' },
            },
          };
          yield {
            type: 'result',
            subtype: 'success',
            is_error: false,
            num_turns: 1,
            origin: { kind: 'task-notification' },
            result: '1..93 94..120',
          };

          const second = await iterator.next();
          if (second.done) return;
          const m2 = second.value;
          yield {
            type: 'command_lifecycle',
            command_uuid: m2.uuid,
            state: 'started',
          };
          for (const frame of makeTextStream('msg_orange', ['orange'], {
            user_message_uuid: m2.uuid,
            user_message_uuids: [m2.uuid],
          })) {
            yield frame;
          }
          yield {
            type: 'result',
            subtype: 'success',
            is_error: false,
            num_turns: 1,
            result: 'orange',
            user_message_uuid: m2.uuid,
            user_message_uuids: [m2.uuid],
          };
        }
        return {
          [Symbol.asyncIterator]: () => run(),
          interrupt: async () => undefined,
        };
      };

      const driver = createClaudeSdkDriver({
        query,
        sdkVersion: '0.3.346',
        ambient: ambientIn(root),
        onTurnStarted: (started) => wakeStarted.resolve(started),
      });
      const session = await driver.open({ profile: sdkProfile(root), cwd: root });
      try {
        const t1 = await session.startTurn(textTurn('t1', 'launch bg'));
        expect(collectText(await drain(t1))).toBe('STARTED');

        releaseWake.resolve();
        const wake = await wakeStarted.promise;
        await wakeMidway.promise;

        await expect(
          session.startTurn(textTurn('t-orange', 'Answer with one word only: orange')),
        ).rejects.toThrow(/A turn is already running in this Claude session/);

        releaseRest.resolve();
        const wakeDeltas = await drain(wake.turn);
        expect(collectText(wakeDeltas)).toBe('1..93 94..120');

        const orangeTurn = await session.startTurn(
          textTurn('t-orange', 'Answer with one word only: orange'),
        );
        const orangeDeltas = await drain(orangeTurn);
        expect(collectText(orangeDeltas)).toBe('orange');
      } finally {
        await session.close();
      }
    }));

  test('isolates a racing startTurn queued behind a wake turn by prompt UUID (claude_background_wake_before_queued_prompt)', () =>
    inScratch('sdk-wake-before-queued-prompt', async (root) => {
      const startedTurns: ClaudeSdkTurnStarted[] = [];
      const wakeStarted = Promise.withResolvers<ClaudeSdkTurnStarted>();
      const usages: ClaudeSdkTurnUsage[] = [];

      const query: ClaudeSdkQuery = ({ prompt }) => {
        async function* run(): AsyncGenerator<unknown> {
          const iterator = prompt[Symbol.asyncIterator]();
          // Turn 1: establishes prompt echo capability and emits task_notification during Turn 1.
          const first = await iterator.next();
          if (first.done) return;
          const m1 = first.value;
          yield { type: 'command_lifecycle', command_uuid: m1.uuid, state: 'queued' };
          yield { type: 'command_lifecycle', command_uuid: m1.uuid, state: 'started' };
          yield {
            type: 'system',
            subtype: 'init',
            session_id: m1.session_id,
            model: 'claude-sonnet-4-6',
          };
          yield {
            type: 'system',
            subtype: 'task_notification',
            task_id: 'agent_b',
            status: 'stopped',
            summary: 'Agent B stopped',
          };
          for (const frame of makeTextStream('msg_b_stopped', ['B_STOPPED'], {
            user_message_uuid: m1.uuid,
            user_message_uuids: [m1.uuid],
          })) {
            yield frame;
          }
          yield {
            type: 'result',
            subtype: 'success',
            is_error: false,
            num_turns: 2,
            result: 'B_STOPPED',
            user_message_uuid: m1.uuid,
            user_message_uuids: [m1.uuid],
          };

          // Host immediately calls startTurn(m2) in a race with Claude's pending wake turn!
          const second = await iterator.next();
          if (second.done) return;
          const m2 = second.value;
          // Exact real Claude sequence (claude_background_wake_before_queued_prompt L187-L317):
          yield { type: 'command_lifecycle', command_uuid: m1.uuid, state: 'completed' };
          yield {
            type: 'system',
            subtype: 'init',
            session_id: m1.session_id,
            model: 'claude-sonnet-4-6',
          };
          yield { type: 'system', subtype: 'status', status: 'requesting' };
          yield { type: 'command_lifecycle', command_uuid: m2.uuid, state: 'queued' };
          for (const frame of makeTextStream('msg_wake_b', [
            "Agent B's kill is confirmed.",
          ])) {
            yield frame;
          }
          yield {
            type: 'result',
            subtype: 'success',
            is_error: false,
            num_turns: 1,
            origin: { kind: 'task-notification' },
            result: "Agent B's kill is confirmed.",
          };

          // Now m2 actually starts!
          yield { type: 'command_lifecycle', command_uuid: m2.uuid, state: 'started' };
          yield {
            type: 'system',
            subtype: 'init',
            session_id: m1.session_id,
            model: 'claude-sonnet-4-6',
          };
          yield {
            type: 'system',
            subtype: 'thinking_tokens',
            user_message_uuid: m2.uuid,
          };
          for (const frame of makeTextStream('msg_resumed', ['RESUMED'], {
            user_message_uuid: m2.uuid,
            user_message_uuids: [m2.uuid],
          })) {
            yield frame;
          }
          yield {
            type: 'result',
            subtype: 'success',
            is_error: false,
            num_turns: 2,
            result: 'RESUMED',
            user_message_uuid: m2.uuid,
            user_message_uuids: [m2.uuid],
          };
        }
        return {
          [Symbol.asyncIterator]: () => run(),
          interrupt: async () => undefined,
        };
      };

      const driver = createClaudeSdkDriver({
        query,
        sdkVersion: '0.3.346',
        ambient: ambientIn(root),
        onTurnUsage: (usage) => usages.push(usage),
        onTurnStarted: (started) => {
          startedTurns.push(started);
          wakeStarted.resolve(started);
        },
      });
      const session = await driver.open({ profile: sdkProfile(root), cwd: root });
      try {
        const t1 = await session.startTurn(textTurn('turn-stop-b', 'Stop Agent B'));
        expect(collectText(await drain(t1))).toBe('B_STOPPED');

        const t2 = await session.startTurn(textTurn('turn-resume-a', 'SendMessage to A'));
        const [wake, t2Deltas] = await Promise.all([wakeStarted.promise, drain(t2)]);
        const wakeDeltas = await drain(wake.turn);

        expect(startedTurns).toHaveLength(1);
        expect(wake.reason).toBe('task-notification');
        expect(collectText(wakeDeltas)).toBe("Agent B's kill is confirmed.");
        expect(wakeDeltas.at(-1)).toMatchObject({
          type: 'turn-end',
          turnId: wake.turnId,
          outcome: 'completed',
        });

        expect(collectText(t2Deltas)).toBe('RESUMED');
        expect(t2Deltas.every((d) => d.turnId === 'turn-resume-a')).toBe(true);
        expect(t2Deltas.at(-1)).toMatchObject({
          type: 'turn-end',
          turnId: 'turn-resume-a',
          outcome: 'completed',
        });
        expect(usages.map((u) => u.turnId)).toEqual([
          'turn-stop-b',
          wake.turnId,
          'turn-resume-a',
        ]);
      } finally {
        await session.close();
      }
    }));

  test('replays held frames to autonomous turn when command_lifecycle(queued) arrives after wake stream started', () =>
    inScratch('sdk-wake-late-queued', async (root) => {
      const wakeStarted = Promise.withResolvers<ClaudeSdkTurnStarted>();

      const query: ClaudeSdkQuery = ({ prompt }) => {
        async function* run(): AsyncGenerator<unknown> {
          const iterator = prompt[Symbol.asyncIterator]();
          const first = await iterator.next();
          if (first.done) return;
          const m1 = first.value;
          yield { type: 'command_lifecycle', command_uuid: m1.uuid, state: 'started' };
          for (const frame of makeTextStream('m1', ['OK1'], {
            user_message_uuid: m1.uuid,
            user_message_uuids: [m1.uuid],
          })) {
            yield frame;
          }
          yield {
            type: 'result',
            subtype: 'success',
            is_error: false,
            num_turns: 1,
            result: 'OK1',
            user_message_uuid: m1.uuid,
            user_message_uuids: [m1.uuid],
          };

          const second = await iterator.next();
          if (second.done) return;
          const m2 = second.value;
          // Wake stream starts BEFORE command_lifecycle(m2, queued) arrives:
          yield {
            type: 'stream_event',
            api_message_id: 'mwake',
            parent_tool_use_id: null,
            event: { type: 'message_start', message: { id: 'mwake' } },
          };
          yield {
            type: 'stream_event',
            api_message_id: 'mwake',
            parent_tool_use_id: null,
            event: {
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'text_delta', text: 'EARLY_PART ' },
            },
          };
          yield { type: 'command_lifecycle', command_uuid: m2.uuid, state: 'queued' };
          yield {
            type: 'stream_event',
            api_message_id: 'mwake',
            parent_tool_use_id: null,
            event: {
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'text_delta', text: 'LATE_PART' },
            },
          };
          yield {
            type: 'result',
            subtype: 'success',
            is_error: false,
            num_turns: 1,
            origin: { kind: 'task-notification' },
            result: 'EARLY_PART LATE_PART',
          };

          yield { type: 'command_lifecycle', command_uuid: m2.uuid, state: 'started' };
          for (const frame of makeTextStream('m2', ['ORANGE'], {
            user_message_uuid: m2.uuid,
            user_message_uuids: [m2.uuid],
          })) {
            yield frame;
          }
          yield {
            type: 'result',
            subtype: 'success',
            is_error: false,
            num_turns: 1,
            result: 'ORANGE',
            user_message_uuid: m2.uuid,
            user_message_uuids: [m2.uuid],
          };
        }
        return {
          [Symbol.asyncIterator]: () => run(),
          interrupt: async () => undefined,
        };
      };

      const driver = createClaudeSdkDriver({
        query,
        sdkVersion: '0.3.346',
        ambient: ambientIn(root),
        onTurnStarted: (started) => wakeStarted.resolve(started),
      });
      const session = await driver.open({ profile: sdkProfile(root), cwd: root });
      try {
        const t1 = await session.startTurn(textTurn('t1', 'first'));
        expect(collectText(await drain(t1))).toBe('OK1');

        const t2 = await session.startTurn(textTurn('t2', 'orange'));
        const [wake, t2Deltas] = await Promise.all([wakeStarted.promise, drain(t2)]);
        expect(collectText(await drain(wake.turn))).toBe('EARLY_PART LATE_PART');
        expect(collectText(t2Deltas)).toBe('ORANGE');
      } finally {
        await session.close();
      }
    }));

  test('supports interrupt() and steerTurn() on a self-started turn including multi-result steer continuation', () =>
    inScratch('sdk-self-started-interrupt-and-steer', async (root) => {
      // Part 1: steerTurn on a self-started turn across two result records.
      const wakeStarted = Promise.withResolvers<ClaudeSdkTurnStarted>();
      const steerReceived = Promise.withResolvers<SDKUserMessage>();
      const releaseWake = Promise.withResolvers<void>();
      let interruptCount = 0;

      const query: ClaudeSdkQuery = ({ prompt }) => {
        async function* run(): AsyncGenerator<unknown> {
          const iterator = prompt[Symbol.asyncIterator]();
          const first = await iterator.next();
          if (first.done) return;
          const m1 = first.value;
          for (const frame of makeTextStream('m1', ['STARTED'], {
            user_message_uuid: m1.uuid,
            user_message_uuids: [m1.uuid],
          })) {
            yield frame;
          }
          yield {
            type: 'result',
            subtype: 'success',
            is_error: false,
            num_turns: 1,
            result: 'STARTED',
            user_message_uuid: m1.uuid,
            user_message_uuids: [m1.uuid],
          };

          await releaseWake.promise;
          yield {
            type: 'stream_event',
            api_message_id: 'mw1',
            parent_tool_use_id: null,
            event: { type: 'message_start', message: { id: 'mw1' } },
          };
          yield {
            type: 'stream_event',
            api_message_id: 'mw1',
            parent_tool_use_id: null,
            event: {
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'text_delta', text: 'WAKE_PHASE ' },
            },
          };

          const steer = await iterator.next();
          if (steer.done) return;
          steerReceived.resolve(steer.value);
          // Intermediate autonomous result arrives BEFORE the steer continuation completes:
          yield {
            type: 'result',
            subtype: 'success',
            is_error: false,
            num_turns: 1,
            origin: { kind: 'task-notification' },
            result: 'WAKE_PHASE',
            usage: { input_tokens: 10, output_tokens: 5 },
          };
          for (const frame of makeTextStream('mw2', ['STEERED_PHASE'], {
            user_message_uuid: steer.value.uuid,
            user_message_uuids: [steer.value.uuid],
          })) {
            yield frame;
          }
          yield {
            type: 'result',
            subtype: 'success',
            is_error: false,
            num_turns: 1,
            result: 'STEERED_PHASE',
            user_message_uuid: steer.value.uuid,
            user_message_uuids: [steer.value.uuid],
            usage: { input_tokens: 20, output_tokens: 7 },
          };

          // Part 2: second self-started turn gets interrupted by host.
          yield {
            type: 'stream_event',
            api_message_id: 'mw3',
            parent_tool_use_id: null,
            event: { type: 'message_start', message: { id: 'mw3' } },
          };
          yield {
            type: 'stream_event',
            api_message_id: 'mw3',
            parent_tool_use_id: null,
            event: {
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'text_delta', text: 'INTERRUPTED_PART' },
            },
          };
          await interruptGate.promise;
          yield {
            type: 'result',
            subtype: 'success',
            is_error: false,
            num_turns: 1,
            terminal_reason: 'aborted_streaming',
            origin: { kind: 'task-notification' },
            result: '',
          };
          await new Promise<never>(() => undefined);
        }
        return {
          [Symbol.asyncIterator]: () => run(),
          interrupt: async () => {
            interruptCount += 1;
            interruptGate.resolve();
          },
        };
      };

      const interruptGate = Promise.withResolvers<void>();
      const secondWakeStarted = Promise.withResolvers<ClaudeSdkTurnStarted>();
      let seenCount = 0;

      const driver = createClaudeSdkDriver({
        query,
        sdkVersion: '0.3.346',
        ambient: ambientIn(root),
        onTurnStarted: (started) => {
          seenCount += 1;
          if (seenCount === 1) wakeStarted.resolve(started);
          else secondWakeStarted.resolve(started);
        },
      });
      const session = await driver.open({ profile: sdkProfile(root), cwd: root });
      try {
        const t1 = await session.startTurn(textTurn('t1', 'go'));
        expect(collectText(await drain(t1))).toBe('STARTED');

        releaseWake.resolve();
        const wake1 = await wakeStarted.promise;
        const steerRes = await session.steerTurn({
          input: [{ type: 'text', text: 'also include summary' }],
          expectedTurnId: wake1.turnId,
          priority: 'next',
        });
        expect(steerRes.turnId).toBe(wake1.turnId);
        const sentSteer = await steerReceived.promise;
        expect(String(sentSteer.uuid)).toBe(steerRes.clientId);

        const wake1Deltas = await drain(wake1.turn);
        expect(collectText(wake1Deltas)).toBe('WAKE_PHASE STEERED_PHASE');
        expect(wake1Deltas.find((d) => d.type === 'usage')).toMatchObject({
          inputTokens: 30,
          outputTokens: 12,
        });
        expect(wake1Deltas.at(-1)).toMatchObject({
          type: 'turn-end',
          turnId: wake1.turnId,
          outcome: 'completed',
        });

        const wake2 = await secondWakeStarted.promise;
        await wake2.turn.interrupt();
        const wake2Deltas = await drain(wake2.turn);
        expect(interruptCount).toBe(1);
        expect(wake2Deltas.at(-1)).toMatchObject({
          type: 'turn-end',
          turnId: wake2.turnId,
          outcome: 'interrupted',
        });
      } finally {
        await session.close();
      }
    }));

  test('contains onTurnStarted errors via onObserverError, fails both active wake and queued host turn on crash, and closes cancelled host turns', () =>
    inScratch('sdk-self-started-resilience', async (root) => {
      const observerErrors: Array<{ hook: string; message: string }> = [];
      const queryExits: Array<{ duringTurn: boolean }> = [];
      const wakeStarted = Promise.withResolvers<ClaudeSdkTurnStarted>();
      const crashNow = Promise.withResolvers<void>();

      const query: ClaudeSdkQuery = ({ prompt }) => {
        async function* run(): AsyncGenerator<unknown> {
          const iterator = prompt[Symbol.asyncIterator]();
          const first = await iterator.next();
          if (first.done) return;
          const m1 = first.value;
          yield { type: 'command_lifecycle', command_uuid: m1.uuid, state: 'started' };
          for (const frame of makeTextStream('m1', ['OK1'], {
            user_message_uuid: m1.uuid,
            user_message_uuids: [m1.uuid],
          })) {
            yield frame;
          }
          yield {
            type: 'result',
            subtype: 'success',
            is_error: false,
            num_turns: 1,
            result: 'OK1',
            user_message_uuid: m1.uuid,
            user_message_uuids: [m1.uuid],
          };

          // Turn 2 cancelled via command_lifecycle without ever starting.
          const second = await iterator.next();
          if (second.done) return;
          yield {
            type: 'command_lifecycle',
            command_uuid: second.value.uuid,
            state: 'queued',
          };
          yield {
            type: 'command_lifecycle',
            command_uuid: second.value.uuid,
            state: 'cancelled',
          };

          // Turn 3 races with a wake turn, then query crashes mid-wake!
          const third = await iterator.next();
          if (third.done) return;
          yield {
            type: 'command_lifecycle',
            command_uuid: third.value.uuid,
            state: 'queued',
          };
          yield {
            type: 'stream_event',
            api_message_id: 'mw_crash',
            parent_tool_use_id: null,
            event: { type: 'message_start', message: { id: 'mw_crash' } },
          };
          await crashNow.promise;
          throw new Error('query-boom-during-wake');
        }
        return {
          [Symbol.asyncIterator]: () => run(),
          interrupt: async () => undefined,
        };
      };

      const driver = createClaudeSdkDriver({
        query,
        sdkVersion: '0.3.346',
        ambient: ambientIn(root),
        onObserverError: (error, hook) => {
          observerErrors.push({
            hook,
            message: error instanceof Error ? error.message : String(error),
          });
        },
        onQueryExit: (_error, context) => {
          queryExits.push({ duringTurn: context.duringTurn });
        },
        onTurnStarted: (started) => {
          wakeStarted.resolve(started);
          throw new Error('observer-exploded');
        },
      });
      const session = await driver.open({ profile: sdkProfile(root), cwd: root });
      try {
        const t1 = await session.startTurn(textTurn('t1', 'one'));
        expect(collectText(await drain(t1))).toBe('OK1');

        const t2 = await session.startTurn(textTurn('t2', 'cancelled'));
        const t2Deltas = await drain(t2);
        expect(t2Deltas.at(-1)).toMatchObject({
          type: 'turn-end',
          turnId: 't2',
          outcome: 'failed',
        });

        const t3 = await session.startTurn(textTurn('t3', 'queued-during-crash'));
        const wake = await wakeStarted.promise;
        expect(observerErrors).toEqual([
          { hook: 'onTurnStarted', message: 'observer-exploded' },
        ]);

        crashNow.resolve();
        await expect(drain(wake.turn)).rejects.toThrow('query-boom-during-wake');
        await expect(drain(t3)).rejects.toThrow('query-boom-during-wake');
        expect(queryExits).toEqual([{ duringTurn: true }]);
      } finally {
        await session.close();
      }
    }));

  test('keeps a racing host turn clean even when onTurnStarted is not configured', () =>
    inScratch('sdk-wake-unobserved-isolation', async (root) => {
      const harness = createFakeClaudeSdkQuery({
        turns: [
          (m1, c) => {
            c.emit({
              type: 'command_lifecycle',
              command_uuid: m1.uuid,
              state: 'started',
            });
            c.emit({
              type: 'result',
              subtype: 'success',
              is_error: false,
              num_turns: 1,
              result: 'DONE1',
              user_message_uuid: m1.uuid,
              user_message_uuids: [m1.uuid],
            });
          },
          (m2, c) => {
            c.emit({ type: 'command_lifecycle', command_uuid: m2.uuid, state: 'queued' });
            c.emit({
              type: 'stream_event',
              api_message_id: 'm_bg',
              parent_tool_use_id: null,
              event: {
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'text_delta', text: 'WRONG_WAKE_TEXT' },
              },
            });
            c.emit({
              type: 'result',
              subtype: 'success',
              is_error: false,
              num_turns: 1,
              origin: { kind: 'task-notification' },
              result: 'WRONG_WAKE_TEXT',
            });
            c.emit({
              type: 'command_lifecycle',
              command_uuid: m2.uuid,
              state: 'started',
            });
            c.emit({
              type: 'stream_event',
              api_message_id: 'm_real',
              parent_tool_use_id: null,
              event: {
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'text_delta', text: 'RIGHT_HOST_TEXT' },
              },
            });
            c.emit({
              type: 'result',
              subtype: 'success',
              is_error: false,
              num_turns: 1,
              result: 'RIGHT_HOST_TEXT',
              user_message_uuid: m2.uuid,
              user_message_uuids: [m2.uuid],
            });
          },
        ],
      });

      const driver = createClaudeSdkDriver({
        query: harness.query,
        sdkVersion: '0.3.346',
        ambient: ambientIn(root),
      });
      const session = await driver.open({ profile: sdkProfile(root), cwd: root });
      try {
        const t1 = await session.startTurn(textTurn('t1', 'one'));
        await drain(t1);

        const t2 = await session.startTurn(textTurn('t2', 'two'));
        const t2Deltas = await drain(t2);
        expect(collectText(t2Deltas)).toBe('RIGHT_HOST_TEXT');
      } finally {
        await session.close();
      }
    }));
});
