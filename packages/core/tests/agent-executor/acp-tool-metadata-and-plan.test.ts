import { describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type AcpUpdateTrack, mapAcpUpdate } from '../../src/agent-executor/acp/v1-map';
import { MAX_TERMINAL_TOOL_CALLS } from '../../src/agent-executor/acp/v1-map-tools';
import {
  ExecutorDeltaSchema,
  ExecutorPlanDeltaSchema,
  projectExecutorDeltas,
} from '../../src/entrypoints/agent-executor';
import {
  AcpPlanEntrySchema,
  AcpSessionUpdateSchema,
  AcpToolLocationSchema,
  type AcpUpdateEvent,
  createAcpDriver,
} from '../../src/entrypoints/agent-executor/acp';
import {
  ambientIn,
  drain,
  inScratch,
  trackedPidFile,
} from '../support/engine-driver-harness';
import { reapAfterEachTest } from '../support/process-reaper';

reapAfterEachTest();

describe('ACP tool metadata, in_progress updates and plan deltas', () => {
  test('AcpSessionUpdateSchema types locations for tool_call/tool_call_update and entries for plan/plan_update', () => {
    const loc = AcpToolLocationSchema.parse({ path: 'src/app.ts', line: 42, column: 3 });
    expect(loc).toEqual({ path: 'src/app.ts', line: 42, column: 3 });

    // 0-indexed LSP/ACP tool locations (line: 0, column: 0) are accepted; negative or fractional coordinates are refused.
    const zeroLoc = AcpToolLocationSchema.parse({
      path: 'src/app.ts',
      line: 0,
      column: 0,
    });
    expect(zeroLoc).toEqual({ path: 'src/app.ts', line: 0, column: 0 });
    expect(
      AcpToolLocationSchema.safeParse({ path: 'src/app.ts', line: -1 }).success,
    ).toBe(false);
    expect(
      AcpToolLocationSchema.safeParse({ path: 'src/app.ts', column: -1 }).success,
    ).toBe(false);
    expect(
      AcpToolLocationSchema.safeParse({ path: 'src/app.ts', line: 1.5 }).success,
    ).toBe(false);

    const entry = AcpPlanEntrySchema.parse({
      content: 'Audit protocol schemas',
      status: 'in_progress',
      priority: 'high',
    });
    expect(entry).toMatchObject({
      content: 'Audit protocol schemas',
      status: 'in_progress',
    });

    const toolUpdate = AcpSessionUpdateSchema.parse({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-1',
      name: 'edit_file',
      title: 'Edit src/app.ts',
      kind: 'edit',
      rawInput: { path: 'src/app.ts' },
      locations: [{ path: 'src/app.ts', line: 10 }],
    });
    expect(toolUpdate.locations).toEqual([{ path: 'src/app.ts', line: 10 }]);

    const planUpdate = AcpSessionUpdateSchema.parse({
      sessionUpdate: 'plan',
      entries: [
        { content: 'Step 1', status: 'completed', priority: 'high' },
        { content: 'Step 2', status: 'in_progress' },
      ],
    });
    expect(planUpdate.entries).toHaveLength(2);
  });

  test('mapAcpUpdate preserves title, kind and locations alongside name and forwards in_progress updates with updated rawInput/locations', () => {
    const track: AcpUpdateTrack = { segment: 0, toolNames: new Map() };

    const initial = mapAcpUpdate(
      AcpSessionUpdateSchema.parse({
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-42',
        name: 'read_file',
        title: 'Read package.json',
        kind: 'read',
        rawInput: { path: 'package.json' },
        locations: [{ path: 'package.json', line: 1 }],
      }),
      'turn-1',
      1,
      track,
    );
    expect(initial).toHaveLength(1);
    const first = ExecutorDeltaSchema.parse(initial[0]);
    expect(first).toMatchObject({
      type: 'tool-call',
      callId: 'tc-42',
      toolName: 'read_file',
      input: { path: 'package.json' },
      provider: {
        schemaVersion: 1,
        provider: 'acp',
        data: {
          title: 'Read package.json',
          kind: 'read',
          locations: [{ path: 'package.json', line: 1 }],
        },
      },
    });

    // Empty in_progress heartbeat carries no new input or metadata -> produces no noisy delta.
    expect(
      mapAcpUpdate(
        AcpSessionUpdateSchema.parse({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-42',
          status: 'in_progress',
        }),
        'turn-1',
        2,
        track,
      ),
    ).toEqual([]);

    // Meaningful in_progress update refines rawInput, title and locations without losing toolName.
    const progress = mapAcpUpdate(
      AcpSessionUpdateSchema.parse({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-42',
        status: 'in_progress',
        title: 'Read package.json lines 1-80',
        rawInput: { path: 'package.json', startLine: 1, endLine: 80 },
        locations: [
          { path: 'package.json', line: 1 },
          { path: 'package.json', line: 80 },
        ],
      }),
      'turn-1',
      3,
      track,
    );
    expect(progress).toHaveLength(1);
    const second = ExecutorDeltaSchema.parse(progress[0]);
    expect(second).toMatchObject({
      type: 'tool-call',
      itemId: 'call:tc-42',
      callId: 'tc-42',
      toolName: 'read_file',
      input: { path: 'package.json', startLine: 1, endLine: 80 },
      provider: {
        schemaVersion: 1,
        provider: 'acp',
        data: {
          title: 'Read package.json lines 1-80',
          kind: 'read',
          status: 'in_progress',
          locations: [
            { path: 'package.json', line: 1 },
            { path: 'package.json', line: 80 },
          ],
        },
      },
    });

    // Completion preserves toolName and carries final locations on tool-result when provided.
    const completed = mapAcpUpdate(
      AcpSessionUpdateSchema.parse({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-42',
        status: 'completed',
        rawOutput: { lines: 80 },
        locations: [{ path: 'package.json', line: 80 }],
      }),
      'turn-1',
      4,
      track,
    );
    expect(completed).toHaveLength(1);
    const third = ExecutorDeltaSchema.parse(completed[0]);
    expect(third).toMatchObject({
      type: 'tool-result',
      callId: 'tc-42',
      toolName: 'read_file',
      outcome: 'success',
      output: { lines: 80 },
      provider: {
        schemaVersion: 1,
        provider: 'acp',
        data: {
          title: 'Read package.json lines 1-80',
          kind: 'read',
          locations: [{ path: 'package.json', line: 80 }],
        },
      },
    });

    // Projection collapses in_progress tool-call replacement cleanly without duplicating tool calls.
    const parts = projectExecutorDeltas([...initial, ...progress, ...completed]);
    expect(parts).toHaveLength(2);
    expect(parts[0]).toMatchObject({
      type: 'tool-call',
      callId: 'tc-42',
      toolName: 'read_file',
      input: { path: 'package.json', startLine: 1, endLine: 80 },
    });
    expect(parts[1]).toMatchObject({
      type: 'tool-result',
      callId: 'tc-42',
      toolName: 'read_file',
      outcome: 'success',
    });
  });

  test('plan, plan_update and plan_removed map to typed ExecutorPlanDelta instead of QUIET', () => {
    const setDeltas = mapAcpUpdate(
      AcpSessionUpdateSchema.parse({
        sessionUpdate: 'plan',
        entries: [
          { content: 'Inspect schemas', status: 'completed', priority: 'high' },
          { content: 'Update mapper', status: 'in_progress', priority: 'medium' },
          {
            content: 'Vendor unknown status step',
            status: 'custom_vendor',
            priority: 'urgent',
          },
        ],
      }),
      'turn-1',
      1,
    );
    expect(setDeltas).toHaveLength(1);
    expect(ExecutorPlanDeltaSchema.parse(setDeltas[0])).toMatchObject({
      type: 'plan',
      itemId: 'plan',
      action: 'set',
      entries: [
        { content: 'Inspect schemas', status: 'completed', priority: 'high' },
        { content: 'Update mapper', status: 'in_progress', priority: 'medium' },
        { content: 'Vendor unknown status step' },
      ],
    });

    const updateDeltas = mapAcpUpdate(
      AcpSessionUpdateSchema.parse({
        sessionUpdate: 'plan_update',
        plan: {
          id: 'plan-7',
          entries: [{ content: 'Run tests', status: 'pending', priority: 'low' }],
        },
      }),
      'turn-1',
      2,
    );
    expect(updateDeltas).toHaveLength(1);
    expect(ExecutorPlanDeltaSchema.parse(updateDeltas[0])).toMatchObject({
      type: 'plan',
      itemId: 'plan:plan-7',
      action: 'update',
      planId: 'plan-7',
      entries: [{ content: 'Run tests', status: 'pending', priority: 'low' }],
    });

    const removedDeltas = mapAcpUpdate(
      AcpSessionUpdateSchema.parse({
        sessionUpdate: 'plan_removed',
        planId: 'plan-7',
      }),
      'turn-1',
      3,
    );
    expect(removedDeltas).toHaveLength(1);
    expect(ExecutorPlanDeltaSchema.parse(removedDeltas[0])).toMatchObject({
      type: 'plan',
      itemId: 'plan:plan-7',
      action: 'remove',
      planId: 'plan-7',
    });

    // Projection ignores plan lifecycle deltas so message parts remain unaffected.
    expect(
      projectExecutorDeltas([...setDeltas, ...updateDeltas, ...removedDeltas]),
    ).toEqual([]);
  });

  test('mapAcpUpdate emits [tool-call, tool-result] with outcome "success" when tool_call arrives already completed and leaves track.toolStates clean', () => {
    const track: AcpUpdateTrack = { segment: 0, toolNames: new Map() };

    const deltas = mapAcpUpdate(
      AcpSessionUpdateSchema.parse({
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-fast-ok',
        name: 'read_file',
        title: 'Read README.md',
        kind: 'read',
        status: 'completed',
        rawInput: { path: 'README.md' },
        rawOutput: { text: '# Hello' },
        locations: [{ path: 'README.md', line: 1 }],
      }),
      'turn-1',
      1,
      track,
    );

    expect(deltas).toHaveLength(2);
    const callDelta = ExecutorDeltaSchema.parse(deltas[0]);
    const resultDelta = ExecutorDeltaSchema.parse(deltas[1]);
    expect(callDelta).toMatchObject({
      type: 'tool-call',
      turnId: 'turn-1',
      itemId: 'call:tc-fast-ok',
      raw: { source: 'acp', type: 'tool_call' },
      callId: 'tc-fast-ok',
      toolName: 'read_file',
      input: { path: 'README.md' },
      provider: {
        schemaVersion: 1,
        provider: 'acp',
        data: {
          title: 'Read README.md',
          kind: 'read',
          locations: [{ path: 'README.md', line: 1 }],
        },
      },
    });
    expect(resultDelta).toMatchObject({
      type: 'tool-result',
      turnId: 'turn-1',
      itemId: 'result:tc-fast-ok',
      raw: { source: 'acp', type: 'tool_call' },
      callId: 'tc-fast-ok',
      toolName: 'read_file',
      outcome: 'success',
      output: { text: '# Hello' },
      provider: {
        schemaVersion: 1,
        provider: 'acp',
        data: {
          title: 'Read README.md',
          kind: 'read',
          locations: [{ path: 'README.md', line: 1 }],
        },
      },
    });
    if (callDelta.type === 'tool-call' && resultDelta.type === 'tool-result') {
      expect(callDelta.provider).not.toBe(resultDelta.provider);
    }
    expect(track.toolStates?.has('tc-fast-ok')).toBeFalsy();
    expect(track.toolNames.get('tc-fast-ok')).toBe('read_file');
    expect(track.terminalToolCalls?.has('tc-fast-ok')).toBe(true);

    const projected = projectExecutorDeltas(deltas);
    expect(projected).toHaveLength(2);
    expect(projected[0]).toMatchObject({ type: 'tool-call', callId: 'tc-fast-ok' });
    expect(projected[1]).toMatchObject({
      type: 'tool-result',
      callId: 'tc-fast-ok',
      outcome: 'success',
      output: { text: '# Hello' },
    });

    // Falsy rawOutput values (0, false, "") are preserved; rawOutput: null falls back to content; stateless call works too.
    const falsyOutput = mapAcpUpdate(
      AcpSessionUpdateSchema.parse({
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-falsy',
        name: 'count',
        status: 'completed',
        rawOutput: 0,
        content: [{ type: 'content', content: { type: 'text', text: 'fallback' } }],
      }),
      'turn-1',
      2,
    );
    expect(falsyOutput).toHaveLength(2);
    expect(falsyOutput[1]).toMatchObject({
      type: 'tool-result',
      outcome: 'success',
      output: 0,
    });

    const nullRawFallsBackToContent = mapAcpUpdate(
      AcpSessionUpdateSchema.parse({
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-null-raw',
        name: 'read_file',
        status: 'completed',
        rawOutput: null,
        content: [{ type: 'content', content: { type: 'text', text: 'from-content' } }],
      }),
      'turn-1',
      3,
      track,
    );
    expect(nullRawFallsBackToContent).toHaveLength(2);
    expect(nullRawFallsBackToContent[1]).toMatchObject({
      type: 'tool-result',
      outcome: 'success',
      output: [{ type: 'content', content: { type: 'text', text: 'from-content' } }],
    });
  });

  test('mapAcpUpdate emits [tool-call, tool-result] with outcome "error" when tool_call arrives already failed', () => {
    const track: AcpUpdateTrack = { segment: 0, toolNames: new Map() };

    const failedWithContent = mapAcpUpdate(
      AcpSessionUpdateSchema.parse({
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-fast-err',
        name: 'read_file',
        title: 'Read missing.ts',
        kind: 'read',
        status: 'failed',
        rawInput: { path: 'missing.ts' },
        content: [{ type: 'content', content: { type: 'text', text: 'ENOENT' } }],
      }),
      'turn-1',
      1,
      track,
    );

    expect(failedWithContent).toHaveLength(2);
    expect(ExecutorDeltaSchema.parse(failedWithContent[0])).toMatchObject({
      type: 'tool-call',
      callId: 'tc-fast-err',
      toolName: 'read_file',
      input: { path: 'missing.ts' },
    });
    expect(ExecutorDeltaSchema.parse(failedWithContent[1])).toMatchObject({
      type: 'tool-result',
      callId: 'tc-fast-err',
      toolName: 'read_file',
      outcome: 'error',
      output: [{ type: 'content', content: { type: 'text', text: 'ENOENT' } }],
      provider: {
        schemaVersion: 1,
        provider: 'acp',
        data: { title: 'Read missing.ts', kind: 'read' },
      },
    });
    expect(track.toolStates?.has('tc-fast-err')).toBeFalsy();

    // Minimal failed tool_call without metadata or output omits provider and output cleanly.
    const failedMinimal = mapAcpUpdate(
      AcpSessionUpdateSchema.parse({
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-fast-err-min',
        name: 'bash',
        status: 'failed',
      }),
      'turn-1',
      2,
      track,
    );
    expect(failedMinimal).toHaveLength(2);
    const minimalResult = ExecutorDeltaSchema.parse(failedMinimal[1]);
    expect(minimalResult).toMatchObject({
      type: 'tool-result',
      callId: 'tc-fast-err-min',
      toolName: 'bash',
      outcome: 'error',
    });
    if (minimalResult.type === 'tool-result') {
      expect(minimalResult.output).toBeUndefined();
      expect(minimalResult.provider).toBeUndefined();
    }
  });

  test('mapAcpUpdate returns only [tool-call] and retains track.toolStates for pending, in_progress, or omitted status until tool_call_update', () => {
    const track: AcpUpdateTrack = { segment: 0, toolNames: new Map() };
    const cases: Array<{ callId: string; status?: string }> = [
      { callId: 'tc-pending', status: 'pending' },
      { callId: 'tc-running', status: 'in_progress' },
      { callId: 'tc-omitted' },
    ];

    let chunk = 0;
    for (const entry of cases) {
      chunk += 1;
      const deltas = mapAcpUpdate(
        AcpSessionUpdateSchema.parse({
          sessionUpdate: 'tool_call',
          toolCallId: entry.callId,
          name: 'read_file',
          title: `Read ${entry.callId}`,
          rawInput: { id: entry.callId },
          ...(entry.status !== undefined && { status: entry.status }),
        }),
        'turn-1',
        chunk,
        track,
      );
      expect(deltas).toHaveLength(1);
      expect(deltas[0]).toMatchObject({ type: 'tool-call', callId: entry.callId });
      expect(track.toolStates?.has(entry.callId)).toBe(true);
      expect(track.terminalToolCalls?.has(entry.callId)).toBeFalsy();
    }

    // Only once tool_call_update reaches a terminal status does each tool emit tool-result and clear toolStates.
    for (const entry of cases) {
      chunk += 1;
      const done = mapAcpUpdate(
        AcpSessionUpdateSchema.parse({
          sessionUpdate: 'tool_call_update',
          toolCallId: entry.callId,
          status: 'completed',
          rawOutput: { done: entry.callId },
        }),
        'turn-1',
        chunk,
        track,
      );
      expect(done).toHaveLength(1);
      expect(done[0]).toMatchObject({
        type: 'tool-result',
        callId: entry.callId,
        toolName: 'read_file',
        outcome: 'success',
        output: { done: entry.callId },
      });
      expect(track.toolStates?.has(entry.callId)).toBe(false);
    }
  });

  test('mapAcpUpdate deduplicates duplicate terminal and stale updates without splitting text segments and bounds terminalToolCalls', () => {
    const track: AcpUpdateTrack = { segment: 0, toolNames: new Map() };

    const initial = mapAcpUpdate(
      AcpSessionUpdateSchema.parse({
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-dup',
        name: 'read_file',
        status: 'completed',
        rawInput: { path: 'a.ts' },
        rawOutput: { content: 'first' },
      }),
      'turn-1',
      1,
      track,
    );
    expect(initial).toHaveLength(2);

    const textBefore = mapAcpUpdate(
      AcpSessionUpdateSchema.parse({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Hello ' },
      }),
      'turn-1',
      2,
      track,
    );
    expect(textBefore).toHaveLength(1);
    const textItemId = textBefore[0]?.itemId;

    // Duplicate terminal tool_call_update, conflicting terminal update, stale in_progress update, and duplicate terminal tool_call are all suppressed.
    expect(
      mapAcpUpdate(
        AcpSessionUpdateSchema.parse({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-dup',
          status: 'completed',
          rawOutput: { content: 'duplicate' },
        }),
        'turn-1',
        3,
        track,
      ),
    ).toEqual([]);
    expect(
      mapAcpUpdate(
        AcpSessionUpdateSchema.parse({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-dup',
          status: 'failed',
        }),
        'turn-1',
        4,
        track,
      ),
    ).toEqual([]);
    expect(
      mapAcpUpdate(
        AcpSessionUpdateSchema.parse({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-dup',
          status: 'in_progress',
          title: 'Stale title',
          rawInput: { stale: true },
        }),
        'turn-1',
        5,
        track,
      ),
    ).toEqual([]);
    expect(
      mapAcpUpdate(
        AcpSessionUpdateSchema.parse({
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-dup',
          name: 'read_file',
          status: 'completed',
          rawOutput: { content: 'duplicate-tool-call' },
        }),
        'turn-1',
        6,
        track,
      ),
    ).toEqual([]);
    expect(track.toolStates?.has('tc-dup')).toBeFalsy();

    // Suppressed duplicates must not flip track.lastKind or split the active text segment.
    const textAfter = mapAcpUpdate(
      AcpSessionUpdateSchema.parse({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'world' },
      }),
      'turn-1',
      7,
      track,
    );
    expect(textAfter).toHaveLength(1);
    expect(textAfter[0]?.itemId).toBe(textItemId);

    // Duplicate terminal tool_call_update after a normal two-step tool_call -> tool_call_update is also suppressed.
    expect(
      mapAcpUpdate(
        AcpSessionUpdateSchema.parse({
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-two-step',
          name: 'read_file',
          status: 'in_progress',
        }),
        'turn-1',
        8,
        track,
      ),
    ).toHaveLength(1);
    expect(
      mapAcpUpdate(
        AcpSessionUpdateSchema.parse({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-two-step',
          status: 'completed',
          rawOutput: { ok: 1 },
        }),
        'turn-1',
        9,
        track,
      ),
    ).toHaveLength(1);
    expect(
      mapAcpUpdate(
        AcpSessionUpdateSchema.parse({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-two-step',
          status: 'completed',
          rawOutput: { ok: 2 },
        }),
        'turn-1',
        10,
        track,
      ),
    ).toEqual([]);

    // Re-emitting a terminal tool_call for an already-open call closes it with only [tool-result] preserving toolName.
    expect(
      mapAcpUpdate(
        AcpSessionUpdateSchema.parse({
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-open-then-terminal-call',
          name: 'grep_search',
          title: 'Search',
          status: 'in_progress',
        }),
        'turn-1',
        11,
        track,
      ),
    ).toHaveLength(1);
    const closedViaToolCall = mapAcpUpdate(
      AcpSessionUpdateSchema.parse({
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-open-then-terminal-call',
        title: 'Search finished',
        status: 'completed',
        rawOutput: { hits: 3 },
      }),
      'turn-1',
      12,
      track,
    );
    expect(closedViaToolCall).toHaveLength(1);
    expect(closedViaToolCall[0]).toMatchObject({
      type: 'tool-result',
      callId: 'tc-open-then-terminal-call',
      toolName: 'grep_search',
      outcome: 'success',
      output: { hits: 3 },
    });
    expect(track.toolStates?.has('tc-open-then-terminal-call')).toBe(false);

    // Reusing an id in a fresh non-terminal tool_call (e.g. across external updates) clears its prior terminal mark.
    expect(
      mapAcpUpdate(
        AcpSessionUpdateSchema.parse({
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-dup',
          name: 'read_file',
          status: 'pending',
        }),
        'turn-1',
        13,
        track,
      ),
    ).toHaveLength(1);
    expect(
      mapAcpUpdate(
        AcpSessionUpdateSchema.parse({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-dup',
          status: 'completed',
          rawOutput: { reused: true },
        }),
        'turn-1',
        14,
        track,
      ),
    ).toMatchObject([
      { type: 'tool-result', callId: 'tc-dup', output: { reused: true } },
    ]);

    // Bounded retention: terminalToolCalls never exceeds MAX_TERMINAL_TOOL_CALLS.
    const boundedTrack: AcpUpdateTrack = { segment: 0, toolNames: new Map() };
    for (let i = 0; i < MAX_TERMINAL_TOOL_CALLS + 5; i += 1) {
      mapAcpUpdate(
        AcpSessionUpdateSchema.parse({
          sessionUpdate: 'tool_call',
          toolCallId: `tc-cap-${i}`,
          name: 'read_file',
          status: 'completed',
        }),
        'turn-1',
        i + 1,
        boundedTrack,
      );
    }
    expect(boundedTrack.terminalToolCalls?.size).toBe(MAX_TERMINAL_TOOL_CALLS);
    expect(boundedTrack.terminalToolCalls?.has('tc-cap-0')).toBe(false);
    expect(
      boundedTrack.terminalToolCalls?.has(`tc-cap-${MAX_TERMINAL_TOOL_CALLS + 4}`),
    ).toBe(true);
  });

  test('createAcpDriver delivers paired tool-call and tool-result deltas for already-terminal tool_call bursts and deduplicates trailing tool_call_update', () =>
    inScratch('acp-terminal-tool-call', async (root) => {
      const scriptPath = join(root, 'terminal-tool-agent.mjs');
      await writeFile(
        scriptPath,
        [
          `import { mkdirSync, writeFileSync } from 'node:fs';`,
          `import { dirname } from 'node:path';`,
          `import { createInterface } from 'node:readline';`,
          'if (process.env.FAKE_ENGINE_PID_FILE) {',
          '  mkdirSync(dirname(process.env.FAKE_ENGINE_PID_FILE), { recursive: true });',
          '  writeFileSync(process.env.FAKE_ENGINE_PID_FILE, String(process.pid));',
          '}',
          `const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\\n');`,
          `const update = (payload) => send({ method: 'session/update', params: { sessionId: 'sess-term', update: payload } });`,
          'const rl = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });',
          `rl.on('line', (line) => {`,
          '  if (!line.trim()) return;',
          '  const req = JSON.parse(line);',
          `  if (req.method === 'initialize') {`,
          `    send({ id: req.id, result: { protocolVersion: 1, agentInfo: { name: 'fake', version: '1.0.0' }, agentCapabilities: { sessionCapabilities: { close: {} } } } });`,
          '    return;',
          '  }',
          `  if (req.method === 'session/new') {`,
          `    send({ id: req.id, result: { sessionId: 'sess-term' } });`,
          '    return;',
          '  }',
          `  if (req.method === 'session/close') {`,
          '    send({ id: req.id, result: {} });',
          '    process.exit(0);',
          '  }',
          `  if (req.method === 'session/prompt') {`,
          `    update({ sessionUpdate: 'tool_call', toolCallId: 'fast-1', name: 'read_file', title: 'Read a.ts', kind: 'read', status: 'completed', rawInput: { path: 'a.ts' }, rawOutput: { content: 'a' }, locations: [{ path: 'a.ts', line: 1 }] });`,
          `    update({ sessionUpdate: 'tool_call', toolCallId: 'fast-2', name: 'read_file', title: 'Read missing.ts', kind: 'read', status: 'failed', rawInput: { path: 'missing.ts' }, content: [{ type: 'content', content: { type: 'text', text: 'ENOENT' } }] });`,
          `    update({ sessionUpdate: 'tool_call_update', toolCallId: 'fast-2', status: 'failed', rawOutput: { duplicate: true } });`,
          `    update({ sessionUpdate: 'tool_call', toolCallId: 'normal-3', name: 'read_file', title: 'Read b.ts', kind: 'read', status: 'in_progress', rawInput: { path: 'b.ts' } });`,
          `    update({ sessionUpdate: 'tool_call_update', toolCallId: 'normal-3', status: 'completed', rawOutput: { content: 'b' } });`,
          `    update({ sessionUpdate: 'tool_call', toolCallId: 'fast-4', name: 'read_file', title: 'Read c.ts', kind: 'read', status: 'completed', rawInput: { path: 'c.ts' }, rawOutput: { content: 'c' } });`,
          `    update({ sessionUpdate: 'tool_call_update', toolCallId: 'fast-4', status: 'completed', rawOutput: { content: 'c-dup' } });`,
          `    send({ id: req.id, result: { stopReason: 'end_turn' } });`,
          '    setTimeout(() => {',
          `      update({ sessionUpdate: 'tool_call', toolCallId: 'ext-1', name: 'read_file', status: 'completed', rawInput: { path: 'ext.ts' }, rawOutput: { ok: true } });`,
          `      update({ sessionUpdate: 'tool_call_update', toolCallId: 'ext-1', status: 'completed', rawOutput: { duplicate: true } });`,
          '    }, 20);',
          '  }',
          '});',
        ].join('\n'),
      );

      const observed: AcpUpdateEvent[] = [];
      let resolveExternal: (() => void) | undefined;
      const externalSeen = new Promise<void>((resolve) => {
        resolveExternal = resolve;
      });
      const driver = createAcpDriver({
        executable: process.execPath,
        args: [scriptPath],
        ambient: ambientIn(root),
        onUpdate: (event) => {
          observed.push(event);
          if (
            !event.duringActiveTurn &&
            observed.filter((e) => !e.duringActiveTurn).length >= 2
          ) {
            resolveExternal?.();
          }
        },
      });
      const session = await driver.open({
        profile: {
          profileId: 'terminal-tool-call',
          engine: 'acp',
          home: join(root, 'home'),
          env: { FAKE_ENGINE_PID_FILE: trackedPidFile(root, 'terminal-tool-call') },
        },
        cwd: root,
      });
      try {
        const deltas = await drain(
          await session.startTurn({
            turnId: 'turn-burst',
            clientId: crypto.randomUUID(),
            input: [{ type: 'text', text: 'read four files' }],
          }),
        );
        for (const delta of deltas) ExecutorDeltaSchema.parse(delta);

        const openTools = new Set<string>();
        const resultsByCall = new Map<
          string,
          Extract<(typeof deltas)[number], { type: 'tool-result' }>[]
        >();
        for (const delta of deltas) {
          if (delta.type === 'tool-call') openTools.add(delta.callId);
          if (delta.type === 'tool-result') {
            openTools.delete(delta.callId);
            const list = resultsByCall.get(delta.callId) ?? [];
            list.push(delta);
            resultsByCall.set(delta.callId, list);
          }
        }
        expect([...openTools]).toEqual([]);
        expect(resultsByCall.size).toBe(4);
        expect(resultsByCall.get('fast-1')).toHaveLength(1);
        expect(resultsByCall.get('fast-1')?.[0]).toMatchObject({
          outcome: 'success',
          output: { content: 'a' },
        });
        expect(resultsByCall.get('fast-2')).toHaveLength(1);
        expect(resultsByCall.get('fast-2')?.[0]).toMatchObject({
          outcome: 'error',
          output: [{ type: 'content', content: { type: 'text', text: 'ENOENT' } }],
        });
        expect(resultsByCall.get('normal-3')).toHaveLength(1);
        expect(resultsByCall.get('normal-3')?.[0]).toMatchObject({
          outcome: 'success',
          output: { content: 'b' },
        });
        expect(resultsByCall.get('fast-4')).toHaveLength(1);
        expect(resultsByCall.get('fast-4')?.[0]).toMatchObject({
          outcome: 'success',
          output: { content: 'c' },
        });

        const projected = projectExecutorDeltas(deltas);
        expect(projected.filter((p) => p.type === 'tool-call')).toHaveLength(4);
        expect(projected.filter((p) => p.type === 'tool-result')).toHaveLength(4);

        await Promise.race([
          externalSeen,
          Bun.sleep(3_000).then(() => {
            throw new Error('Timed out waiting for external terminal tool_call updates');
          }),
        ]);
        const externalEvents = observed.filter((event) => !event.duringActiveTurn);
        expect(externalEvents).toHaveLength(2);
        expect(externalEvents[0]?.deltas).toMatchObject([
          { type: 'tool-call', callId: 'ext-1', toolName: 'read_file' },
          {
            type: 'tool-result',
            callId: 'ext-1',
            outcome: 'success',
            output: { ok: true },
          },
        ]);
        expect(externalEvents[1]?.deltas).toEqual([]);
      } finally {
        await session.close();
      }
    }));
});
