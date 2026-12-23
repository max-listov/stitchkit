/**
 * Contract, unit, and concurrency tests for `ClaudeSdkSession.steerTurn()` and
 * `createClaudeSdkDriver().capabilities.steer`: soft mid-turn folding, multi-result
 * continuations (`user_message_uuids` and `command_lifecycle`), usage accumulation,
 * post-interrupt queued-steer cancellation, image resolution via `resolveFile`, and
 * fail-closed refusal on idle/closed/interrupted/racing/broken streams.
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { ExecutorDelta } from '../../src/entrypoints/agent-executor';
import { createClaudeCliDriver } from '../../src/entrypoints/agent-executor/claude';
import {
  ClaudeSdkSteerPrioritySchema,
  type ClaudeSdkTurnUsage,
  createClaudeSdkDriver,
} from '../../src/entrypoints/agent-executor/claude-sdk';
import { createFakeClaudeSdkQuery } from '../../src/entrypoints/agent-executor/testing/claude-sdk';
import { ambientIn, inScratch } from '../support/engine-driver-harness';

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_BASE64 = Buffer.from(PNG_BYTES).toString('base64');

function sdkProfile(root: string) {
  return { profileId: 'steer-prof', engine: 'claude-sdk' as const, home: `${root}/home` };
}

async function drain(turn: {
  deltas: AsyncIterable<ExecutorDelta>;
}): Promise<ExecutorDelta[]> {
  const out: ExecutorDelta[] = [];
  for await (const delta of turn.deltas) out.push(delta);
  return out;
}

describe('Claude SDK mid-turn steerTurn', () => {
  test('advertises capabilities.steer true on driver and info() while keeping claude-cli steer false', async () => {
    const unusedQuery = () => {
      throw new Error('query should not run during capability inspection');
    };
    const sdk = createClaudeSdkDriver({ query: unusedQuery, sdkVersion: '0.3.353' });
    const sdkWithImages = createClaudeSdkDriver({
      query: unusedQuery,
      sdkVersion: '0.3.353',
      resolveFile: async () => PNG_BYTES,
    });
    const cli = createClaudeCliDriver();

    expect(sdk.capabilities.steer).toBe(true);
    expect((await sdk.info()).capabilities?.steer).toBe(true);
    expect(sdkWithImages.capabilities.steer).toBe(true);
    expect((await sdkWithImages.info()).capabilities?.steer).toBe(true);
    expect(cli.capabilities.steer).toBe(false);

    expect(ClaudeSdkSteerPrioritySchema.parse('next')).toBe('next');
    expect(ClaudeSdkSteerPrioritySchema.parse('now')).toBe('now');
    expect(ClaudeSdkSteerPrioritySchema.safeParse('later').success).toBe(false);
    expect(ClaudeSdkSteerPrioritySchema.safeParse('').success).toBe(false);
  });

  test('steers an active turn with folded single result, explicit/generated UUID, expectedTurnId, priority, and resolveFile images', () =>
    inScratch('sdk-steer-folded', async (root) => {
      const steerMessageSeen = Promise.withResolvers<SDKUserMessage>();
      const steer2MessageSeen = Promise.withResolvers<SDKUserMessage>();
      const imageSteerSeen = Promise.withResolvers<SDKUserMessage>();
      const harness = createFakeClaudeSdkQuery({
        turns: [
          (initial, controller) => {
            controller.emit({
              type: 'command_lifecycle',
              command_uuid: initial.uuid,
              state: 'started',
            });
            controller.emit({
              type: 'stream_event',
              api_message_id: 'm1',
              event: {
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'text_delta', text: 'working...' },
              },
            });
          },
          (steer1, controller) => {
            steerMessageSeen.resolve(steer1);
            controller.emit({
              type: 'command_lifecycle',
              command_uuid: steer1.uuid,
              state: 'queued',
            });
            controller.emit({
              type: 'user',
              uuid: steer1.uuid,
              isReplay: true,
              message: { role: 'user', content: steer1.message.content },
            });
            controller.emit({
              type: 'command_lifecycle',
              command_uuid: steer1.uuid,
              state: 'started',
            });
          },
          (steer2, controller) => {
            steer2MessageSeen.resolve(steer2);
            controller.emit({
              type: 'command_lifecycle',
              command_uuid: steer2.uuid,
              state: 'queued',
            });
            controller.emit({
              type: 'command_lifecycle',
              command_uuid: steer2.uuid,
              state: 'started',
            });
          },
          (steer3, controller) => {
            imageSteerSeen.resolve(steer3);
            const initUuid = controller.promptMessages[0]?.uuid;
            const s1 = controller.promptMessages[1]?.uuid;
            const s2 = controller.promptMessages[2]?.uuid;
            controller.emit({
              type: 'command_lifecycle',
              command_uuid: s1,
              state: 'completed',
            });
            controller.emit({
              type: 'command_lifecycle',
              command_uuid: s2,
              state: 'completed',
            });
            controller.emit({
              type: 'command_lifecycle',
              command_uuid: steer3.uuid,
              state: 'completed',
            });
            controller.emit({
              type: 'stream_event',
              api_message_id: 'm2',
              event: {
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'text_delta', text: 'folded-reply' },
              },
            });
            controller.emit({
              type: 'result',
              subtype: 'success',
              is_error: false,
              session_id: 's-fold',
              terminal_reason: 'completed',
              result: 'folded-reply',
              user_message_uuid: initUuid,
              user_message_uuids: [initUuid, s1, s2, steer3.uuid],
            });
          },
        ],
      });

      const resolvedRefs: string[] = [];
      const driver = createClaudeSdkDriver({
        query: harness.query,
        sdkVersion: '0.3.353',
        ambient: ambientIn(root),
        resolveFile: async (reference) => {
          resolvedRefs.push(reference);
          return PNG_BYTES;
        },
      });

      const session = await driver.open({ profile: sdkProfile(root), cwd: root });
      try {
        const initUuid = randomUUID();
        const steerUuid = randomUUID();
        const turn = await session.startTurn({
          turnId: 'turn-fold',
          clientId: initUuid,
          input: [{ type: 'text', text: 'start work' }],
        });

        // 1. Explicit UUID + expectedTurnId + default priority ('next')
        const ack1 = await session.steerTurn({
          clientId: steerUuid,
          expectedTurnId: 'turn-fold',
          input: [{ type: 'text', text: 'redirect softly' }],
        });
        expect(ack1).toEqual({ turnId: 'turn-fold', clientId: steerUuid });
        const wire1 = await steerMessageSeen.promise;
        expect(wire1).toEqual({
          type: 'user',
          message: { role: 'user', content: 'redirect softly' },
          parent_tool_use_id: null,
          uuid: steerUuid,
          session_id: session.nativeThreadId,
          priority: 'next',
        });

        // 2. Omitted clientId generates a valid UUID + explicit priority 'now'
        const ack2 = await session.steerTurn({
          priority: 'now',
          input: [{ type: 'text', text: 'urgent note' }],
        });
        expect(ack2.turnId).toBe('turn-fold');
        expect(ack2.clientId).toMatch(
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
        );
        const wire2 = await steer2MessageSeen.promise;
        expect<string | undefined>(wire2.uuid).toBe(ack2.clientId);
        expect(wire2.priority).toBe('now');

        // 3. Image + text steer via resolveFile
        const imgUuid = randomUUID();
        const ack3 = await session.steerTurn({
          clientId: imgUuid,
          input: [
            { type: 'file', reference: 'steer-img-1', mediaType: 'image/png' },
            { type: 'text', text: 'check this image' },
          ],
        });
        expect(ack3).toEqual({ turnId: 'turn-fold', clientId: imgUuid });
        const wire3 = await imageSteerSeen.promise;
        expect(resolvedRefs).toEqual(['steer-img-1']);
        expect(wire3.message.content).toEqual([
          {
            type: 'image',
            source: { type: 'base64', media_type: 'image/png', data: PNG_BASE64 },
          },
          { type: 'text', text: 'check this image' },
        ]);

        const deltas = await drain(turn);
        expect(deltas.filter((d) => d.type === 'error')).toEqual([]);
        expect(deltas.filter((d) => d.type === 'turn-end')).toEqual([
          expect.objectContaining({
            type: 'turn-end',
            turnId: 'turn-fold',
            outcome: 'completed',
          }),
        ]);
        const text = deltas
          .filter((d) => d.type === 'text')
          .map((d) => d.text)
          .join('');
        expect(text).toBe('working...folded-reply');
      } finally {
        await session.close();
      }
    }));

  test('keeps active turn open across multi-result continuations, coalesced multi-steers, stale approval drain, and sums usage for onTurnUsage', () =>
    inScratch('sdk-steer-multi-result', async (root) => {
      const turnUsages: ClaudeSdkTurnUsage[] = [];
      let stalePermissionResult: unknown;

      // Subcase A: 2 results (result #1 for initUuid with held approval, result #2 for steerUuid)
      const harnessA = createFakeClaudeSdkQuery({
        turns: [
          (initial, controller) => {
            controller.emit({
              type: 'system',
              subtype: 'init',
              session_id: 's-multi',
              model: 'claude-sonnet-4-5',
            });
            controller.emit({
              type: 'stream_event',
              api_message_id: 'm1',
              event: {
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'text_delta', text: 'phase-1 ' },
              },
            });
            // Leave a permission request un-answered until result #1 arrives to prove intermediate drain.
            void controller
              .askPermission('Bash', { command: 'ls' }, { toolUseID: 't-stale' })
              .then((res) => {
                stalePermissionResult = res;
              });
            controller.emit({
              type: 'command_lifecycle',
              command_uuid: initial.uuid,
              state: 'started',
            });
          },
          (steer1, controller) => {
            const initUuid = controller.promptMessages[0]?.uuid;
            controller.emit({
              type: 'command_lifecycle',
              command_uuid: steer1.uuid,
              state: 'queued',
            });
            // Result #1 covers ONLY initUuid: must NOT end turn or fire onTurnUsage yet.
            controller.emit({
              type: 'result',
              subtype: 'success',
              is_error: false,
              session_id: 's-multi',
              terminal_reason: 'aborted_streaming',
              result: 'phase-1 ',
              total_cost_usd: 0.001,
              usage: { input_tokens: 20, output_tokens: 10 },
              modelUsage: {
                'claude-sonnet-4-5': {
                  inputTokens: 20,
                  outputTokens: 10,
                  costUSD: 0.001,
                },
              },
              user_message_uuid: initUuid,
              user_message_uuids: [initUuid],
            });
            controller.emit({
              type: 'command_lifecycle',
              command_uuid: initUuid,
              state: 'cancelled',
            });
            controller.emit({
              type: 'command_lifecycle',
              command_uuid: steer1.uuid,
              state: 'started',
            });
            controller.emit({
              type: 'stream_event',
              api_message_id: 'm2',
              event: {
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'text_delta', text: 'phase-2' },
              },
            });
            // Result #2 covers steer1: ends the turn with summed usage (20+30=50, 10+15=25).
            controller.emit({
              type: 'result',
              subtype: 'success',
              is_error: false,
              session_id: 's-multi',
              terminal_reason: 'completed',
              result: 'phase-2',
              total_cost_usd: 0.003,
              usage: { input_tokens: 30, output_tokens: 15 },
              modelUsage: {
                'claude-sonnet-4-5': {
                  inputTokens: 50,
                  outputTokens: 25,
                  costUSD: 0.003,
                },
              },
              user_message_uuid: steer1.uuid,
              user_message_uuids: [steer1.uuid],
            });
          },
        ],
      });

      const driverA = createClaudeSdkDriver({
        query: harnessA.query,
        sdkVersion: '0.3.353',
        ambient: ambientIn(root),
        onTurnUsage: (usage) => turnUsages.push(usage),
      });
      const sessA = await driverA.open({ profile: sdkProfile(root), cwd: root });
      try {
        const turn = await sessA.startTurn({
          turnId: 'turn-multi',
          clientId: randomUUID(),
          input: [{ type: 'text', text: 'first' }],
        });
        const deltas: ExecutorDelta[] = [];
        let steered = false;
        for await (const delta of turn.deltas) {
          deltas.push(delta);
          if (delta.type === 'request' && !steered) {
            steered = true;
            await sessA.steerTurn({
              priority: 'now',
              input: [{ type: 'text', text: 'switch course' }],
            });
          }
        }
        expect(stalePermissionResult).toEqual({
          behavior: 'deny',
          message: 'The turn ended',
          interrupt: true,
        });
        expect(deltas.some((d) => d.type === 'request-resolved')).toBe(true);
        expect(
          deltas
            .filter((d) => d.type === 'text')
            .map((d) => d.text)
            .join(''),
        ).toBe('phase-1 phase-2');
        expect(deltas.filter((d) => d.type === 'turn-end')).toEqual([
          expect.objectContaining({
            type: 'turn-end',
            turnId: 'turn-multi',
            outcome: 'completed',
          }),
        ]);
        const usageDeltas = deltas.filter((d) => d.type === 'usage');
        expect(usageDeltas).toHaveLength(1);
        expect(usageDeltas[0]).toMatchObject({
          inputTokens: 50,
          outputTokens: 25,
          costUsd: 0.003,
        });
        expect(turnUsages).toHaveLength(1);
        expect(turnUsages[0]?.modelUsageDelta?.['claude-sonnet-4-5']).toMatchObject({
          inputTokens: 50,
          outputTokens: 25,
        });
        expect(turnUsages[0]?.otherUsage).toEqual({ inputTokens: 0, outputTokens: 0 });
      } finally {
        await sessA.close();
      }

      // Subcase B: Two coalesced steers in result #2 + legacy fallback without user_message_uuids
      const harnessB = createFakeClaudeSdkQuery({
        turns: [
          (_init, controller) => {
            controller.emit({
              type: 'stream_event',
              api_message_id: 'b1',
              event: {
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'text_delta', text: 'b-init ' },
              },
            });
          },
          (_s1, _controller) => {
            // Wait for second steer to arrive as well.
          },
          (s2, controller) => {
            const initUuid = controller.promptMessages[0]?.uuid;
            const s1 = controller.promptMessages[1]?.uuid;
            controller.emit({
              type: 'result',
              subtype: 'success',
              is_error: false,
              terminal_reason: 'aborted_streaming',
              user_message_uuids: [initUuid],
            });
            controller.emit({
              type: 'stream_event',
              api_message_id: 'b2',
              event: {
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'text_delta', text: 'b-coalesced' },
              },
            });
            controller.emit({
              type: 'result',
              subtype: 'success',
              is_error: false,
              terminal_reason: 'completed',
              user_message_uuids: [s1, s2.uuid],
            });
          },
          // Turn 2: legacy query without user_message_uuids (aborted_streaming then completed)
          (_init2, _controller) => {
            // wait for steer
          },
          (_steerLegacy, controller) => {
            controller.emit({
              type: 'result',
              subtype: 'success',
              is_error: false,
              terminal_reason: 'aborted_streaming',
            });
            controller.emit({
              type: 'stream_event',
              api_message_id: 'l2',
              event: {
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'text_delta', text: 'legacy-after-abort' },
              },
            });
            controller.emit({
              type: 'result',
              subtype: 'success',
              is_error: false,
              terminal_reason: 'completed',
            });
          },
        ],
      });

      const driverB = createClaudeSdkDriver({
        query: harnessB.query,
        sdkVersion: '0.3.340',
        ambient: ambientIn(root),
      });
      const sessB = await driverB.open({ profile: sdkProfile(root), cwd: root });
      try {
        const t1 = await sessB.startTurn({
          turnId: 't-coalesce',
          clientId: randomUUID(),
          input: [{ type: 'text', text: 'init' }],
        });
        await sessB.steerTurn({ priority: 'now', input: [{ type: 'text', text: 's1' }] });
        await sessB.steerTurn({ priority: 'now', input: [{ type: 'text', text: 's2' }] });
        const d1 = await drain(t1);
        expect(
          d1
            .filter((d) => d.type === 'text')
            .map((d) => d.text)
            .join(''),
        ).toBe('b-init b-coalesced');
        expect(d1.filter((d) => d.type === 'turn-end')).toHaveLength(1);

        const t2 = await sessB.startTurn({
          turnId: 't-legacy',
          clientId: randomUUID(),
          input: [{ type: 'text', text: 'init2' }],
        });
        await sessB.steerTurn({
          priority: 'now',
          input: [{ type: 'text', text: 'legacy' }],
        });
        const d2 = await drain(t2);
        expect(
          d2
            .filter((d) => d.type === 'text')
            .map((d) => d.text)
            .join(''),
        ).toBe('legacy-after-abort');
        expect(d2.filter((d) => d.type === 'turn-end')).toHaveLength(1);
      } finally {
        await sessB.close();
      }
    }));

  test('re-issues query.interrupt() when a queued steer starts after turn.interrupt() and settles cleanly as interrupted', () =>
    inScratch('sdk-steer-interrupt-after-steer', async (root) => {
      let interruptCount = 0;
      const steerStarted = Promise.withResolvers<void>();
      const secondInterrupt = Promise.withResolvers<void>();

      const driver = createClaudeSdkDriver({
        sdkVersion: '0.3.353',
        ambient: ambientIn(root),
        query: ({ prompt }) => {
          const iter = prompt[Symbol.asyncIterator]();
          async function* run(): AsyncGenerator<unknown> {
            const first = await iter.next();
            if (first.done) return;
            const second = await iter.next();
            if (second.done) return;
            const initUuid = first.value.uuid;
            const steerUuid = second.value.uuid;
            yield { type: 'command_lifecycle', command_uuid: steerUuid, state: 'queued' };
            await steerStarted.promise;
            // First turn aborted by caller's turn.interrupt()
            yield {
              type: 'result',
              subtype: 'error_during_execution',
              is_error: true,
              terminal_reason: 'aborted_tools',
              user_message_uuids: [initUuid],
            };
            yield {
              type: 'command_lifecycle',
              command_uuid: initUuid,
              state: 'cancelled',
            };
            // Claude starts the queued steer anyway — driver must re-issue query.interrupt().
            yield {
              type: 'command_lifecycle',
              command_uuid: steerUuid,
              state: 'started',
            };
            await secondInterrupt.promise;
            yield {
              type: 'result',
              subtype: 'error_during_execution',
              is_error: true,
              terminal_reason: 'aborted_streaming',
              user_message_uuids: [steerUuid],
            };
            yield {
              type: 'command_lifecycle',
              command_uuid: steerUuid,
              state: 'cancelled',
            };
            // Subsequent turn on the same session must work cleanly.
            const third = await iter.next();
            if (third.done) return;
            yield {
              type: 'result',
              subtype: 'success',
              is_error: false,
              terminal_reason: 'completed',
              user_message_uuids: [third.value.uuid],
            };
          }
          const records = run();
          return {
            [Symbol.asyncIterator]: () => records,
            async interrupt() {
              interruptCount += 1;
              if (interruptCount === 1) steerStarted.resolve();
              if (interruptCount === 2) secondInterrupt.resolve();
            },
          };
        },
      });

      const session = await driver.open({ profile: sdkProfile(root), cwd: root });
      try {
        const turn1 = await session.startTurn({
          turnId: 't-int',
          clientId: randomUUID(),
          input: [{ type: 'text', text: 'first' }],
        });
        await session.steerTurn({ input: [{ type: 'text', text: 'queued-steer' }] });
        await turn1.interrupt();
        const deltas1 = await drain(turn1);
        expect(interruptCount).toBe(2);
        expect(deltas1.filter((d) => d.type === 'turn-end')).toEqual([
          expect.objectContaining({
            type: 'turn-end',
            turnId: 't-int',
            outcome: 'interrupted',
          }),
        ]);

        const turn2 = await session.startTurn({
          turnId: 't-after-int',
          clientId: randomUUID(),
          input: [{ type: 'text', text: 'fresh turn' }],
        });
        const deltas2 = await drain(turn2);
        expect(deltas2.filter((d) => d.type === 'turn-end')).toEqual([
          expect.objectContaining({
            type: 'turn-end',
            turnId: 't-after-int',
            outcome: 'completed',
          }),
        ]);
      } finally {
        await session.close();
      }
    }));

  test('refuses steerTurn honestly when idle, closed, invalid, or duplicate, and fails turn cleanly if query crashes after steer', () =>
    inScratch('sdk-steer-refusals', async (root) => {
      let resolveCalls = 0;
      const crashAfterSteer = Promise.withResolvers<void>();
      let runNumber = 0;

      const driver = createClaudeSdkDriver({
        sdkVersion: '0.3.353',
        ambient: ambientIn(root),
        resolveFile: async () => {
          resolveCalls += 1;
          return PNG_BYTES;
        },
        query: ({ prompt }) => {
          runNumber += 1;
          const currentRun = runNumber;
          const iter = prompt[Symbol.asyncIterator]();
          async function* run(): AsyncGenerator<unknown> {
            const first = await iter.next();
            if (first.done) return;
            if (currentRun === 1) {
              const steered = await iter.next();
              if (steered.done) return;
              await crashAfterSteer.promise;
              throw new Error('stream broken after steer');
            }
            yield {
              type: 'result',
              subtype: 'success',
              is_error: false,
              user_message_uuids: [first.value.uuid],
            };
          }
          const records = run();
          return {
            [Symbol.asyncIterator]: () => records,
            interrupt: async () => undefined,
          };
        },
      });

      const session = await driver.open({ profile: sdkProfile(root), cwd: root });
      const imageInput = [
        { type: 'file' as const, reference: 'img-1', mediaType: 'image/png' },
      ];
      try {
        // 1. Idle before any turn -> refuses eagerly without calling resolveFile.
        await expect(session.steerTurn({ input: imageInput })).rejects.toThrow(
          /no Claude turn is currently running/,
        );
        expect(resolveCalls).toBe(0);

        const initUuid = randomUUID();
        const turn1 = await session.startTurn({
          turnId: 't-1',
          clientId: initUuid,
          input: [{ type: 'text', text: 'start' }],
        });

        // 2. Eager argument validation errors (all before resolveFile).
        await expect(session.steerTurn({ input: [] })).rejects.toThrow(
          /at least one input part/,
        );
        await expect(
          session.steerTurn({ clientId: 'not-a-uuid', input: imageInput }),
        ).rejects.toThrow(/UUID client id/);
        await expect(
          session.steerTurn({ expectedTurnId: '   ', input: imageInput }),
        ).rejects.toThrow(/non-empty expectedTurnId/);
        await expect(
          session.steerTurn({ expectedTurnId: 'other-turn', input: imageInput }),
        ).rejects.toThrow(
          /Expected active Claude turn other-turn, but current turn is t-1/,
        );
        await expect(
          // @ts-expect-error not what the type asks for: the test hands over exactly this
          session.steerTurn({ priority: 'later', input: imageInput }),
        ).rejects.toThrow(/priority must be "next" or "now"/);
        await expect(
          session.steerTurn({ clientId: initUuid, input: imageInput }),
        ).rejects.toThrow(/already active on this turn/);
        expect(resolveCalls).toBe(0);

        // 3. Duplicate active steer clientId is refused eagerly.
        const steerUuid = randomUUID();
        await session.steerTurn({
          clientId: steerUuid,
          input: [{ type: 'text', text: 'first steer' }],
        });
        await expect(
          session.steerTurn({ clientId: steerUuid, input: imageInput }),
        ).rejects.toThrow(/already active on this turn/);
        expect(resolveCalls).toBe(0);

        // 4. Query breaks after steer was sent -> turn fails promptly and next turn recovers on a new query.
        crashAfterSteer.resolve();
        await expect(drain(turn1)).rejects.toThrow(/stream broken after steer/);

        // Idle after failed turn -> refuses eagerly.
        await expect(
          session.steerTurn({ input: [{ type: 'text', text: 'idle' }] }),
        ).rejects.toThrow(/no Claude turn is currently running/);

        const turn2 = await session.startTurn({
          turnId: 't-2',
          clientId: randomUUID(),
          input: [{ type: 'text', text: 'recovered' }],
        });
        const deltas2 = await drain(turn2);
        expect(deltas2.filter((d) => d.type === 'turn-end')).toEqual([
          expect.objectContaining({
            type: 'turn-end',
            turnId: 't-2',
            outcome: 'completed',
          }),
        ]);
        expect(runNumber).toBe(2);
      } finally {
        await session.close();
      }

      // 5. Closed session refuses eagerly without calling resolveFile.
      const callsBeforeClosed = resolveCalls;
      await expect(session.steerTurn({ input: imageInput })).rejects.toThrow(
        /session is closed/,
      );
      expect(resolveCalls).toBe(callsBeforeClosed);
    }));

  test('refuses steerTurn on post-await races (turn ended, interrupted, query crashed), missing resolveFile, and pending steer cap', () =>
    inScratch('sdk-steer-races-and-cap', async (root) => {
      // A. Missing resolveFile refuses image steer without pushing onto prompt.
      const pushedWithoutResolver: SDKUserMessage[] = [];
      const noImgDriver = createClaudeSdkDriver({
        sdkVersion: '0.3.353',
        ambient: ambientIn(root),
        query: ({ prompt }) => {
          async function* run(): AsyncGenerator<unknown> {
            for await (const msg of prompt) {
              pushedWithoutResolver.push(msg);
              if (pushedWithoutResolver.length === 1) {
                // Hold open until closed
                await new Promise(() => undefined);
              }
            }
          }
          const records = run();
          return {
            [Symbol.asyncIterator]: () => records,
            interrupt: async () => undefined,
          };
        },
      });
      const noImgSess = await noImgDriver.open({ profile: sdkProfile(root), cwd: root });
      try {
        await noImgSess.startTurn({
          turnId: 't-noimg',
          clientId: randomUUID(),
          input: [{ type: 'text', text: 'hello' }],
        });
        await expect(
          noImgSess.steerTurn({
            input: [{ type: 'file', reference: 'r1', mediaType: 'image/png' }],
          }),
        ).rejects.toThrow(/resolveFile/);
        expect(pushedWithoutResolver).toHaveLength(1);
      } finally {
        await noImgSess.close();
      }

      // B. Post-await races: turn ends during resolveFile, turn interrupted during resolveFile,
      //    query crashes during resolveFile, and 64-steer cap.
      let nextFileRelease = Promise.withResolvers<() => void>();
      const enterFile = () => {
        const gate = Promise.withResolvers<void>();
        nextFileRelease.resolve(gate.resolve);
        return gate.promise;
      };
      let mode: 'end' | 'interrupt' | 'crash' | 'cap' = 'end';
      let turnGate = Promise.withResolvers<void>();
      const sentMessages: SDKUserMessage[] = [];

      const raceDriver = createClaudeSdkDriver({
        sdkVersion: '0.3.353',
        ambient: ambientIn(root),
        resolveFile: async () => {
          await enterFile();
          return PNG_BYTES;
        },
        query: ({ prompt }) => {
          const iter = prompt[Symbol.asyncIterator]();
          async function* run(): AsyncGenerator<unknown> {
            for (;;) {
              const next = await iter.next();
              if (next.done) return;
              sentMessages.push(next.value);
              if (mode === 'end') {
                await turnGate.promise;
                yield {
                  type: 'result',
                  subtype: 'success',
                  is_error: false,
                  user_message_uuids: [next.value.uuid],
                };
              } else if (mode === 'interrupt') {
                await turnGate.promise;
                yield {
                  type: 'result',
                  subtype: 'error_during_execution',
                  is_error: true,
                  user_message_uuids: [next.value.uuid],
                };
              } else if (mode === 'crash') {
                await turnGate.promise;
                throw new Error('query exploded during resolveFile');
              } else {
                await turnGate.promise;
                return;
              }
            }
          }
          const records = run();
          return {
            [Symbol.asyncIterator]: () => records,
            interrupt: async () => undefined,
          };
        },
      });

      const sess = await raceDriver.open({ profile: sdkProfile(root), cwd: root });
      const img = [{ type: 'file' as const, reference: 'f', mediaType: 'image/png' }];
      try {
        // Race 1: turn ends while resolveFile is awaited
        mode = 'end';
        turnGate = Promise.withResolvers<void>();
        const tEnd = await sess.startTurn({
          turnId: 'race-end',
          clientId: randomUUID(),
          input: [{ type: 'text', text: '1' }],
        });
        nextFileRelease = Promise.withResolvers<() => void>();
        const pEnd = sess.steerTurn({ input: img });
        const releaseEnd = await nextFileRelease.promise;
        turnGate.resolve();
        await drain(tEnd);
        releaseEnd();
        await expect(pEnd).rejects.toThrow(/ended before steering was sent/);

        // Race 2: turn interrupted while resolveFile is awaited
        mode = 'interrupt';
        turnGate = Promise.withResolvers<void>();
        const tInt = await sess.startTurn({
          turnId: 'race-int',
          clientId: randomUUID(),
          input: [{ type: 'text', text: '2' }],
        });
        nextFileRelease = Promise.withResolvers<() => void>();
        const pInt = sess.steerTurn({ input: img });
        const releaseInt = await nextFileRelease.promise;
        await tInt.interrupt();
        releaseInt();
        await expect(pInt).rejects.toThrow(/was interrupted/);
        // Subsequent steer on interrupted turn also refuses eagerly.
        await expect(
          sess.steerTurn({ input: [{ type: 'text', text: 'late' }] }),
        ).rejects.toThrow(/was interrupted/);
        turnGate.resolve();
        await drain(tInt);

        // Race 3: query crashes while resolveFile is awaited
        mode = 'crash';
        turnGate = Promise.withResolvers<void>();
        const tCrash = await sess.startTurn({
          turnId: 'race-crash',
          clientId: randomUUID(),
          input: [{ type: 'text', text: '3' }],
        });
        nextFileRelease = Promise.withResolvers<() => void>();
        const pCrash = sess.steerTurn({ input: img });
        const releaseCrash = await nextFileRelease.promise;
        turnGate.resolve();
        await expect(drain(tCrash)).rejects.toThrow(/query exploded/);
        releaseCrash();
        await expect(pCrash).rejects.toThrow(/ended before steering was sent/);

        // Cap: 65th concurrent steer on one active turn is rejected with RangeError (I10).
        mode = 'cap';
        turnGate = Promise.withResolvers<void>();
        await sess.startTurn({
          turnId: 'cap-turn',
          clientId: randomUUID(),
          input: [{ type: 'text', text: '4' }],
        });
        for (let i = 0; i < 64; i += 1) {
          await sess.steerTurn({ input: [{ type: 'text', text: `steer-${i}` }] });
        }
        await expect(
          sess.steerTurn({ input: [{ type: 'text', text: 'steer-64-overflow' }] }),
        ).rejects.toThrow(RangeError);
      } finally {
        await sess.close();
      }
    }));
});
