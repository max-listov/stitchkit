/**
 * Regression tests for Remote Control in `stitchkit/agent-executor/claude-sdk`:
 * explicit host-only `enableRemoteControl(true/false)`, runtime refusal when the configured SDK
 * omits `Query.enableRemoteControl`, `remoteControlAvailable` from `initializationResult()` and
 * `probeCapabilities()`, `system/bridge_state` events stripped of session access URLs/credentials,
 * and remote-initiated turns delivered through `onTurnStarted` without a local `startTurn()`.
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import {
  query as realSdkQuery,
  type SDKControlInitializeResponse,
  type SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import type { ExecutorDelta } from '../../src/entrypoints/agent-executor';
import {
  type ClaudeRuntimeEvent,
  ClaudeRuntimeEventSchema,
  type ClaudeSdkQuery,
  ClaudeSdkRemoteControlUnsupportedError,
  type ClaudeSdkTurnStarted,
  createClaudeSdkDriver,
} from '../../src/entrypoints/agent-executor/claude-sdk';
import { ambientIn, inScratch } from '../support/engine-driver-harness';
import { instanceOf } from '../support/narrow';

function sdkProfile(root: string) {
  return {
    profileId: 'remote-control-prof',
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

function makeFakeInitializeResponse(
  extra?: Record<string, unknown>,
): SDKControlInitializeResponse {
  return {
    commands: [],
    agents: [],
    output_style: 'default',
    available_output_styles: ['default'],
    models: [],
    account: {},
    ...extra,
  };
}

interface ControlledQueryHarness {
  readonly query: ClaudeSdkQuery;
  push(record: unknown): void;
  finish(): void;
  readonly rcCalls: Array<{
    readonly enabled: boolean;
    readonly name: string | undefined;
    readonly options: unknown;
  }>;
  readonly receivedPrompts: SDKUserMessage[];
}

function createControlledQuery(config?: {
  readonly initExtra?: Record<string, unknown>;
  readonly omitEnableRemoteControl?: boolean;
  readonly enableRemoteControlImpl?: (
    enabled: boolean,
    name?: string,
    options?: unknown,
  ) => Promise<unknown>;
}): ControlledQueryHarness {
  const queue: unknown[] = [];
  let wake: (() => void) | undefined;
  let ended = false;
  const rcCalls: ControlledQueryHarness['rcCalls'] = [];
  const receivedPrompts: SDKUserMessage[] = [];

  const push = (record: unknown) => {
    queue.push(record);
    wake?.();
  };
  const finish = () => {
    ended = true;
    wake?.();
  };

  const query: ClaudeSdkQuery = ({ prompt }) => {
    void (async () => {
      try {
        for await (const msg of prompt) {
          receivedPrompts.push(msg);
        }
      } catch {
        // Closed prompt stream.
      }
    })();

    const run = {
      async interrupt() {
        // Test harness no-op.
      },
      close() {
        finish();
      },
      async initializationResult() {
        return makeFakeInitializeResponse(config?.initExtra);
      },
      async supportedModels() {
        return [];
      },
      async supportedCommands() {
        return [];
      },
      async accountInfo() {
        return {};
      },
      ...(!config?.omitEnableRemoteControl && {
        async enableRemoteControl(
          enabled: boolean,
          name?: string,
          options?: unknown,
        ): Promise<unknown> {
          rcCalls.push({ enabled, name, options });
          if (config?.enableRemoteControlImpl !== undefined) {
            return config.enableRemoteControlImpl(enabled, name, options);
          }
          if (!enabled) return undefined;
          return {
            session_url: 'https://claude.ai/code/session_secret_abc',
            connect_url: 'https://claude.ai/code/connect_secret_xyz',
            environment_id: 'env_secret_123',
            bridge_epoch: 1,
            bridge_session_id: 'cse_bridge_001',
            keeps_session_on_exit: true,
          };
        },
      }),
      async *[Symbol.asyncIterator]() {
        for (;;) {
          if (queue.length > 0) {
            yield queue.shift();
            continue;
          }
          if (ended) return;
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
      },
    };
    return run;
  };

  return { query, push, finish, rcCalls, receivedPrompts };
}

describe('claude-sdk Remote Control', () => {
  test('enables with typed options, returns access URLs only to caller, and disables cleanly', async () => {
    await inScratch('rc', async (root) => {
      const harness = createControlledQuery({
        initExtra: { remote_control_available: true, remote_control_auto_enable: true },
      });
      const events: ClaudeRuntimeEvent[] = [];
      const driver = createClaudeSdkDriver({
        query: harness.query,
        sdkVersion: '0.3.357',
        ambient: ambientIn(root),
        onEvent: (event) => events.push(event),
      });

      const session = await driver.open({ profile: sdkProfile(root), cwd: root });
      try {
        expect(session.remoteControlAvailable).toBeUndefined();
        await session.initializationResult();
        expect(session.remoteControlAvailable).toBe(true);
        // `remote_control_auto_enable: true` never auto-enables without explicit host call.
        expect(harness.rcCalls).toHaveLength(0);

        const enabled = await session.enableRemoteControl(true, {
          name: 'stitchmux-probe',
          reattachSessionId: 'cse_prev_42',
          keepSessionOnExit: true,
          startBranch: 'main',
          titleGenerated: false,
        });
        expect(enabled).toEqual({
          enabled: true,
          bridgeSessionId: 'cse_bridge_001',
          sessionUrl: 'https://claude.ai/code/session_secret_abc',
          connectUrl: 'https://claude.ai/code/connect_secret_xyz',
          environmentId: 'env_secret_123',
          bridgeEpoch: 1,
          keepsSessionOnExit: true,
        });
        expect(harness.rcCalls).toEqual([
          {
            enabled: true,
            name: 'stitchmux-probe',
            options: {
              reattachSessionId: 'cse_prev_42',
              keepSessionOnExit: true,
              startBranch: 'main',
              titleGenerated: false,
            },
          },
        ]);

        const disabled = await session.enableRemoteControl(false);
        expect(disabled).toEqual({ enabled: false });
        expect(harness.rcCalls[1]).toEqual({
          enabled: false,
          name: undefined,
          options: undefined,
        });
      } finally {
        await session.close();
      }
    });
  });

  test('fails with typed ClaudeSdkRemoteControlUnsupportedError when SDK omits enableRemoteControl', async () => {
    await inScratch('rc', async (root) => {
      const harness = createControlledQuery({ omitEnableRemoteControl: true });
      const driver = createClaudeSdkDriver({
        query: harness.query,
        sdkVersion: '0.3.200',
        ambient: ambientIn(root),
      });

      const session = await driver.open({ profile: sdkProfile(root), cwd: root });
      try {
        let caught: unknown;
        try {
          await session.enableRemoteControl(true, { name: 'test' });
        } catch (error) {
          caught = error;
        }
        const unsupported = instanceOf(caught, ClaudeSdkRemoteControlUnsupportedError);
        expect(unsupported.code).toBe('CLAUDE_SDK_REMOTE_CONTROL_UNSUPPORTED');
      } finally {
        await session.close();
      }
    });
  });

  test('rejects invalid options and never leaks session URLs in error messages', async () => {
    await inScratch('rc', async (root) => {
      const secretUrl = 'https://claude.ai/code/secret-token-should-never-leak';
      const harness = createControlledQuery({
        enableRemoteControlImpl: async () => secretUrl,
      });
      const driver = createClaudeSdkDriver({
        query: harness.query,
        sdkVersion: '0.3.357',
        ambient: ambientIn(root),
      });

      const session = await driver.open({ profile: sdkProfile(root), cwd: root });
      try {
        await expect(session.enableRemoteControl(true, { name: '   ' })).rejects.toThrow(
          TypeError,
        );
        await expect(
          session.enableRemoteControl(false, { name: 'ignored' }),
        ).rejects.toThrow(TypeError);

        let caught: unknown;
        try {
          await session.enableRemoteControl(true);
        } catch (error) {
          caught = error;
        }
        const err = instanceOf(caught, Error);
        expect(err.message).not.toContain(secretUrl);
      } finally {
        await session.close();
      }
    });
  });

  test('reads remoteControlAvailable in probeCapabilities and distinguishes false from absent', async () => {
    await inScratch('rc', async (root) => {
      const availableHarness = createControlledQuery({
        initExtra: { remote_control_available: true, remote_control_auto_enable: true },
      });
      const availableDriver = createClaudeSdkDriver({
        query: availableHarness.query,
        sdkVersion: '0.3.357',
        ambient: ambientIn(root),
      });
      const probeTrue = await availableDriver.probeCapabilities({
        profile: sdkProfile(root),
        cwd: root,
      });
      expect(probeTrue.remoteControlAvailable).toBe(true);
      expect(availableHarness.rcCalls).toHaveLength(0);

      const absentHarness = createControlledQuery({ initExtra: {} });
      const absentDriver = createClaudeSdkDriver({
        query: absentHarness.query,
        sdkVersion: '0.3.200',
        ambient: ambientIn(root),
      });
      const probeAbsent = await absentDriver.probeCapabilities({
        profile: sdkProfile(root),
        cwd: root,
      });
      expect(probeAbsent.remoteControlAvailable).toBeUndefined();

      const falseHarness = createControlledQuery({
        initExtra: { remote_control_available: false },
      });
      const falseDriver = createClaudeSdkDriver({
        query: falseHarness.query,
        sdkVersion: '0.3.357',
        ambient: ambientIn(root),
      });
      const session = await falseDriver.open({ profile: sdkProfile(root), cwd: root });
      try {
        await session.initializationResult();
        expect(session.remoteControlAvailable).toBe(false);
      } finally {
        await session.close();
      }
    });
  });

  test('delivers system/bridge_state via onEvent stripped of session access URLs and routes remote turns via onTurnStarted', async () => {
    await inScratch('rc', async (root) => {
      const harness = createControlledQuery({
        initExtra: { remote_control_available: true },
      });
      const events: ClaudeRuntimeEvent[] = [];
      const startedTurns: ClaudeSdkTurnStarted[] = [];
      const driver = createClaudeSdkDriver({
        query: harness.query,
        sdkVersion: '0.3.357',
        ambient: ambientIn(root),
        onEvent: (event) => events.push(event),
        onTurnStarted: (started) => startedTurns.push(started),
      });

      const session = await driver.open({ profile: sdkProfile(root), cwd: root });
      try {
        // Host calls enableRemoteControl without ever calling startTurn(): the reader loop starts.
        const enabled = await session.enableRemoteControl(true, {
          name: 'remote-session',
        });
        expect(enabled.enabled).toBe(true);

        // Bridge state frame containing sensitive access fields: must reach onEvent stripped.
        harness.push({
          type: 'system',
          subtype: 'bridge_state',
          state: 'ready',
          bridge_session_id: 'cse_bridge_001',
          bridge_epoch: 1,
          session_url: 'https://claude.ai/code/LEAK_SESSION',
          connect_url: 'https://claude.ai/code/LEAK_CONNECT',
          environment_id: 'env_LEAK_ID',
          work_secret: 'secret_LEAK_WORK',
          uuid: randomUUID(),
          session_id: session.nativeThreadId,
        });

        // Remote user turn arrives with no local startTurn(): user note + stream + assistant + result.
        harness.push({
          type: 'user',
          isReplay: false,
          parent_tool_use_id: null,
          message: { role: 'user', content: 'Hello from mobile' },
        });
        harness.push({
          type: 'stream_event',
          api_message_id: 'msg_remote_1',
          parent_tool_use_id: null,
          event: { type: 'message_start', message: { id: 'msg_remote_1' } },
        });
        harness.push({
          type: 'stream_event',
          api_message_id: 'msg_remote_1',
          parent_tool_use_id: null,
          event: {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: 'Reply to remote prompt.' },
          },
        });
        harness.push({
          type: 'assistant',
          parent_tool_use_id: null,
          message: {
            id: 'msg_remote_1',
            model: 'claude-sonnet-4-6',
            content: [{ type: 'text', text: 'Reply to remote prompt.' }],
          },
        });
        // What a live CLI writes beside the turn for the Claude apps, in it and after it.
        const pushNotes = () => {
          for (const subtype of ['post_turn_summary', 'task_summary', 'session_metadata'])
            harness.push({ type: 'system', subtype, session_id: session.nativeThreadId });
          for (const type of ['active_goal', 'autocompact_state']) harness.push({ type });
        };
        pushNotes();
        // One with a meaning stays visible.
        harness.push({ type: 'system', subtype: 'mirror_error' });
        harness.push({
          type: 'result',
          subtype: 'success',
          is_error: false,
          num_turns: 1,
          result: 'Reply to remote prompt.',
        });
        pushNotes();

        // Wait for remote turn to open and drain completely.
        const deadline = Date.now() + 2000;
        while (startedTurns.length === 0 && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 10));
        }
        expect(startedTurns).toHaveLength(1);
        const remoteStarted = startedTurns[0];
        if (remoteStarted === undefined) {
          throw new Error('Expected remote turn to open via onTurnStarted');
        }
        expect(remoteStarted.reason).toBe('autonomous');
        const deltas = await drain(remoteStarted.turn);
        expect(collectText(deltas)).toBe('Reply to remote prompt.');
        expect(
          deltas.some((d) => d.type === 'turn-end' && d.outcome === 'completed'),
        ).toBe(true);
        expect(deltas.filter((d) => d.type === 'error').map((d) => d.raw.type)).toEqual([
          'system/mirror_error',
        ]);
        expect(startedTurns).toHaveLength(1);

        // Verify bridge_state event arrived and stripped every sensitive credential/URL field.
        expect(events).toHaveLength(1);
        const bridgeEvent = events[0];
        expect(bridgeEvent?.type).toBe('bridge_state');
        expect(ClaudeRuntimeEventSchema.safeParse(bridgeEvent).success).toBe(true);
        const serialized = JSON.stringify(bridgeEvent);
        expect(serialized).not.toContain('LEAK_SESSION');
        expect(serialized).not.toContain('LEAK_CONNECT');
        expect(serialized).not.toContain('env_LEAK_ID');
        expect(serialized).not.toContain('secret_LEAK_WORK');
        if (bridgeEvent?.type === 'bridge_state') {
          expect(bridgeEvent.state).toBe('ready');
          expect(bridgeEvent.bridgeSessionId).toBe('cse_bridge_001');
          expect(bridgeEvent.bridgeEpoch).toBe(1);
        }

        // Subsequent disconnect event also delivered cleanly.
        harness.push({
          type: 'system',
          subtype: 'bridge_state',
          state: 'disconnected',
          reason: 'network_lost',
        });
        const deadline2 = Date.now() + 2000;
        while (events.length < 2 && Date.now() < deadline2) {
          await new Promise((r) => setTimeout(r, 10));
        }
        expect(events[1]).toMatchObject({
          type: 'bridge_state',
          state: 'disconnected',
          reason: 'network_lost',
        });

        // Session returned cleanly to idle and accepts a normal host startTurn().
        const hostTurn = await session.startTurn({
          turnId: 'host-after-remote',
          clientId: randomUUID(),
          input: [{ type: 'text', text: 'Local follow-up' }],
        });
        harness.push({
          type: 'stream_event',
          api_message_id: 'msg_host_2',
          parent_tool_use_id: null,
          event: { type: 'message_start', message: { id: 'msg_host_2' } },
        });
        harness.push({
          type: 'stream_event',
          api_message_id: 'msg_host_2',
          parent_tool_use_id: null,
          event: {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: 'Host reply.' },
          },
        });
        harness.push({
          type: 'result',
          subtype: 'success',
          is_error: false,
          num_turns: 1,
          result: 'Host reply.',
        });
        const hostDeltas = await drain(hostTurn);
        expect(collectText(hostDeltas)).toBe('Host reply.');
      } finally {
        await session.close();
      }
    });
  });

  test('populates remoteControlAvailable during verifyDelegation, resets on query exit, and keeps real SDK query assignable without casts', async () => {
    const assignableRealQuery: ClaudeSdkQuery = realSdkQuery;
    expect(typeof assignableRealQuery).toBe('function');

    await inScratch('rc-exit', async (root) => {
      const harness = createControlledQuery({
        initExtra: { hooks_applied: true, remote_control_available: true },
      });
      const exits: Array<{ duringTurn: boolean }> = [];
      const driver = createClaudeSdkDriver({
        query: harness.query,
        sdkVersion: '0.3.357',
        ambient: ambientIn(root),
        verifyDelegation: { requireHooksApplied: true },
        onQueryExit: (_error, ctx) => exits.push({ duringTurn: ctx.duringTurn }),
      });

      const session = await driver.open({ profile: sdkProfile(root), cwd: root });
      try {
        expect(session.remoteControlAvailable).toBe(true);
        harness.finish();
        const deadline = Date.now() + 2000;
        while (exits.length === 0 && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 10));
        }
        expect(exits).toEqual([{ duringTurn: false }]);
        expect(session.remoteControlAvailable).toBeUndefined();
      } finally {
        await session.close();
      }
    });
  });
});
