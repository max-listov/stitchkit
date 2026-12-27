import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import {
  createSqliteAgentRuntimeStore,
  type SqliteDatabase,
  type SqliteValue,
} from '../src/agent-runtime/stores/sqlite-bun';
import {
  AGENT_CHILD_TOOL_DESCRIPTORS,
  createAgentChildManager,
  createAgentChildTools,
} from '../src/entrypoints/agent-runtime';
import { issuedRunContext } from './support/issued-run-context';
import { shaped } from './support/narrow';

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanup.splice(0)) fn();
});

function openSqlite(filePath: string): SqliteDatabase {
  const raw = new Database(filePath, { create: true });
  return {
    exec: (sql) => raw.exec(sql),
    prepare(sql) {
      const statement = raw.query(sql);
      return {
        get: (...parameters: SqliteValue[]) => statement.get(...parameters),
        all: (...parameters: SqliteValue[]) => statement.all(...parameters),
        run: (...parameters: SqliteValue[]) => ({
          changes: statement.run(...parameters).changes,
        }),
      };
    },
    close: () => raw.close(),
  };
}

type ChildTools = ReturnType<typeof createAgentChildTools>;

function toolByName(tools: ChildTools, name: string) {
  const found = tools.find((candidate) => candidate.name === name);
  if (!found) throw new Error(`Expected child tool ${name}`);
  return found;
}

describe('agent child helpers: spawn_agent, wait_agents, restart honesty, stop cascade, and permission ceiling', () => {
  test('spawn_agent starts helpers without waiting, requestKey is idempotent, wait_agents collects settled and pending with readResult and describe', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'sk-child-helpers-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const durable = createSqliteAgentRuntimeStore({
      database: openSqlite(path.join(dir, 'state.sqlite')),
    });
    cleanup.push(() => {
      void durable.close();
    });

    const resolvers = new Map<
      string,
      PromiseWithResolvers<{ resultReference?: string }>
    >();
    const payloads = new Map<string, { summary: string }>();
    let spawnCount = 0;

    const manager = createAgentChildManager({
      store: durable.store,
      host: durable.host,
      remainingBudget: () => ({ milliseconds: 600_000, tokens: 100_000 }),
      maxActiveChildren: 4,
      spawn: ({ childConversationId }) => {
        spawnCount += 1;
        const deferred = Promise.withResolvers<{ resultReference?: string }>();
        resolvers.set(childConversationId, deferred);
        return {
          result: deferred.promise,
          stopPolicy: () => undefined,
        };
      },
    });

    expect(AGENT_CHILD_TOOL_DESCRIPTORS.map((d) => d.name)).toEqual([
      'subagent',
      'subagent_fork',
      'spawn_agent',
      'wait_agents',
      'list_agents',
      'send_message',
      'interrupt_agent',
    ]);

    const tools = createAgentChildTools({
      manager,
      run: issuedRunContext('parent-1'),
      readResult: (child) =>
        child.resultReference ? payloads.get(child.resultReference) : undefined,
      describe: (child) => ({ label: `helper:${child.childConversationId.slice(0, 8)}` }),
    });

    const first = shaped(
      await toolByName(tools, 'spawn_agent').handler({
        input: {
          childInput: { task: 'fast work' },
          budget: { milliseconds: 30_000 },
          requestKey: 'fast-task',
        },
      }),
      z.object({ childConversationId: z.string(), state: z.string() }),
    );
    expect(first.state).toBe('running');

    // Repeating the same requestKey returns the existing child without spawning another.
    const duplicate = shaped(
      await toolByName(tools, 'spawn_agent').handler({
        input: {
          childInput: { task: 'fast work' },
          budget: { milliseconds: 30_000 },
          requestKey: 'fast-task',
        },
      }),
      z.object({ childConversationId: z.string(), state: z.string() }),
    );
    expect(duplicate.childConversationId).toBe(first.childConversationId);
    expect(spawnCount).toBe(1);

    const second = shaped(
      await toolByName(tools, 'spawn_agent').handler({
        input: {
          childInput: { task: 'slow work' },
          budget: { milliseconds: 30_000 },
          requestKey: 'slow-task',
        },
      }),
      z.object({ childConversationId: z.string(), state: z.string() }),
    );
    expect(spawnCount).toBe(2);

    // Finish only the first helper; wait_agents with short timeout returns first in results and second in pending.
    payloads.set('ref-fast', { summary: 'fast done' });
    resolvers.get(first.childConversationId)?.resolve({ resultReference: 'ref-fast' });

    const partial = shaped(
      await toolByName(tools, 'wait_agents').handler({
        input: {
          childConversationIds: [
            first.childConversationId,
            second.childConversationId,
            first.childConversationId,
          ],
          timeoutMs: 40,
        },
      }),
      z.object({
        results: z.array(
          z.object({
            childConversationId: z.string(),
            state: z.string(),
            resultReference: z.string().optional(),
            result: z.unknown().optional(),
          }),
        ),
        pending: z.array(z.string()),
      }),
    );
    expect(partial.results).toEqual([
      {
        childConversationId: first.childConversationId,
        state: 'finished',
        resultReference: 'ref-fast',
        result: { summary: 'fast done' },
      },
    ]);
    expect(partial.pending).toEqual([second.childConversationId]);

    // Finish the second helper and collect it.
    payloads.set('ref-slow', { summary: 'slow done' });
    resolvers.get(second.childConversationId)?.resolve({ resultReference: 'ref-slow' });
    const done = shaped(
      await toolByName(tools, 'wait_agents').handler({
        input: {
          childConversationIds: [second.childConversationId],
          timeoutMs: 5_000,
        },
      }),
      z.object({
        results: z.array(
          z.object({
            childConversationId: z.string(),
            state: z.string(),
            resultReference: z.string().optional(),
            result: z.unknown().optional(),
          }),
        ),
        pending: z.array(z.string()),
      }),
    );
    expect(done.pending).toEqual([]);
    expect(done.results[0]?.result).toEqual({ summary: 'slow done' });

    // list_agents includes describe() detail.
    const listed = shaped(
      await toolByName(tools, 'list_agents').handler({ input: {} }),
      z.object({
        children: z.array(
          z.looseObject({
            childConversationId: z.string(),
            detail: z.object({ label: z.string() }),
          }),
        ),
      }),
    );
    expect(listed.children).toHaveLength(2);
    expect(listed.children[0]?.detail.label).toContain('helper:');

    // Foreign child id is refused by wait_agents.
    const otherTools = createAgentChildTools({
      manager,
      run: issuedRunContext('other-parent'),
    });
    await expect(
      toolByName(otherTools, 'wait_agents').handler({
        input: { childConversationIds: [first.childConversationId], timeoutMs: 0 },
      }),
    ).rejects.toThrow('Unknown child conversation');
  });

  test('parent finishes before helper: result survives and is readable after process restart; running helper at restart recovers honestly as lost', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'sk-child-restart-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const dbFile = path.join(dir, 'state.sqlite');
    const durableResults = new Map<string, string>();

    // Process 1: parent spawns two helpers and its run ends before either finishes.
    const durable1 = createSqliteAgentRuntimeStore({ database: openSqlite(dbFile) });
    const resolvers = new Map<
      string,
      PromiseWithResolvers<{ resultReference?: string }>
    >();
    const manager1 = createAgentChildManager({
      store: durable1.store,
      host: durable1.host,
      remainingBudget: () => ({ milliseconds: 600_000 }),
      maxActiveChildren: 4,
      spawn: ({ childConversationId }) => {
        const d = Promise.withResolvers<{ resultReference?: string }>();
        resolvers.set(childConversationId, d);
        return { result: d.promise, stopPolicy: () => undefined };
      },
    });
    const parentRun1 = issuedRunContext('parent-durable');
    const tools1 = createAgentChildTools({ manager: manager1, run: parentRun1 });

    const finishingChild = shaped(
      await toolByName(tools1, 'spawn_agent').handler({
        input: {
          childInput: { task: 'will finish after parent turn' },
          budget: { milliseconds: 30_000 },
        },
      }),
      z.object({ childConversationId: z.string() }),
    );
    const interruptedByCrashChild = shaped(
      await toolByName(tools1, 'spawn_agent').handler({
        input: {
          childInput: { task: 'still running when host restarts' },
          budget: { milliseconds: 30_000 },
        },
      }),
      z.object({ childConversationId: z.string() }),
    );

    // Parent turn 1 is over; helper 1 finishes afterward.
    durableResults.set('durable-ref-1', 'survived restart intact');
    resolvers
      .get(finishingChild.childConversationId)
      ?.resolve({ resultReference: 'durable-ref-1' });
    await manager1.waitChild(finishingChild.childConversationId);
    // Helper 2 is STILL running when Process 1 shuts down / restarts.
    await durable1.close();

    // Process 2: fresh store & manager over the same SQLite database.
    const durable2 = createSqliteAgentRuntimeStore({ database: openSqlite(dbFile) });
    cleanup.push(() => {
      void durable2.close();
    });
    const manager2 = createAgentChildManager({
      store: durable2.store,
      host: durable2.host,
      remainingBudget: () => ({ milliseconds: 600_000 }),
      maxActiveChildren: 4,
      spawn: () => {
        throw new Error('no new spawns expected during recovery');
      },
    });

    const recovered = await manager2.recoverChildren();
    expect(recovered.map((r) => [r.childConversationId, r.state])).toEqual([
      [interruptedByCrashChild.childConversationId, 'lost'],
    ]);

    const tools2 = createAgentChildTools({
      manager: manager2,
      run: issuedRunContext('parent-durable'),
      readResult: (child) =>
        child.resultReference ? durableResults.get(child.resultReference) : undefined,
    });
    const collected = shaped(
      await toolByName(tools2, 'wait_agents').handler({
        input: {
          childConversationIds: [
            finishingChild.childConversationId,
            interruptedByCrashChild.childConversationId,
          ],
          timeoutMs: 0,
        },
      }),
      z.object({
        results: z.array(
          z.object({
            childConversationId: z.string(),
            state: z.string(),
            resultReference: z.string().optional(),
            result: z.unknown().optional(),
          }),
        ),
        pending: z.array(z.string()),
      }),
    );
    expect(collected.pending).toEqual([]);
    expect(collected.results).toEqual([
      {
        childConversationId: finishingChild.childConversationId,
        state: 'finished',
        resultReference: 'durable-ref-1',
        result: 'survived restart intact',
      },
      {
        childConversationId: interruptedByCrashChild.childConversationId,
        state: 'lost',
      },
    ]);
  });

  test('stopping the parent stops all its helpers, and permissions/model/count limits are enforced by the application', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'sk-child-policy-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const durable = createSqliteAgentRuntimeStore({
      database: openSqlite(path.join(dir, 'state.sqlite')),
    });
    cleanup.push(() => {
      void durable.close();
    });

    const parentPermissions = new Map<string, 'reader' | 'writer'>([
      ['parent-ro', 'reader'],
    ]);
    const allowedModels = new Set(['model-fast']);
    const stopped: string[] = [];
    let spawns = 0;

    const manager = createAgentChildManager({
      store: durable.store,
      host: durable.host,
      remainingBudget: () => ({ milliseconds: 600_000 }),
      maxActiveChildren: 2,
      authorizeSpawn: ({ parentConversationId, childInput }) => {
        const parsed = z
          .object({
            permission: z.enum(['reader', 'writer']).default('reader'),
            modelId: z.string().optional(),
          })
          .parse(childInput);
        const parentTier = parentPermissions.get(parentConversationId) ?? 'reader';
        if (parentTier === 'reader' && parsed.permission === 'writer') {
          throw new Error('Helper cannot receive broader permissions than its parent');
        }
        if (parsed.modelId && !allowedModels.has(parsed.modelId)) {
          throw new Error(`Model ${parsed.modelId} is not allowed`);
        }
      },
      spawn: ({ childConversationId }) => {
        spawns += 1;
        return {
          result: new Promise(() => undefined),
          stopPolicy: (reason) => {
            stopped.push(`${childConversationId}:${reason}`);
          },
        };
      },
    });

    const tools = createAgentChildTools({
      manager,
      run: issuedRunContext('parent-ro'),
      validateSpawn: ({ childInput }) => {
        const parsed = z.looseObject({ task: z.string().optional() }).parse(childInput);
        if (parsed.task === 'forbidden-by-tool-policy') {
          throw new Error('Blocked by validateSpawn');
        }
      },
    });

    // Helper requesting broader permissions than parent is refused before spawn.
    await expect(
      toolByName(tools, 'spawn_agent').handler({
        input: {
          childInput: { permission: 'writer' },
          budget: { milliseconds: 10_000 },
        },
      }),
    ).rejects.toThrow('broader permissions');

    // Disallowed model is refused before spawn.
    await expect(
      toolByName(tools, 'spawn_agent').handler({
        input: {
          childInput: { permission: 'reader', modelId: 'model-forbidden' },
          budget: { milliseconds: 10_000 },
        },
      }),
    ).rejects.toThrow('not allowed');

    // validateSpawn hook blocks before manager.spawnChild runs.
    await expect(
      toolByName(tools, 'spawn_agent').handler({
        input: {
          childInput: { permission: 'reader', task: 'forbidden-by-tool-policy' },
          budget: { milliseconds: 10_000 },
        },
      }),
    ).rejects.toThrow('Blocked by validateSpawn');
    expect(spawns).toBe(0);

    // Spawn 2 valid helpers; 3rd exceeds maxActiveChildren (2).
    const h1 = shaped(
      await toolByName(tools, 'spawn_agent').handler({
        input: {
          childInput: { permission: 'reader', modelId: 'model-fast' },
          budget: { milliseconds: 10_000 },
        },
      }),
      z.object({ childConversationId: z.string() }),
    );
    const h2 = shaped(
      await toolByName(tools, 'spawn_agent').handler({
        input: {
          childInput: { permission: 'reader', modelId: 'model-fast' },
          budget: { milliseconds: 10_000 },
        },
      }),
      z.object({ childConversationId: z.string() }),
    );
    await expect(
      toolByName(tools, 'spawn_agent').handler({
        input: {
          childInput: { permission: 'reader', modelId: 'model-fast' },
          budget: { milliseconds: 10_000 },
        },
      }),
    ).rejects.toThrow('active children');
    expect(spawns).toBe(2);

    // Stopping parent cascades to stop all running helpers.
    await manager.stopChildren('parent-ro');
    expect(stopped.sort()).toEqual(
      [
        `${h1.childConversationId}:parent-stopped`,
        `${h2.childConversationId}:parent-stopped`,
      ].sort(),
    );
    const rows = await manager.listChildren('parent-ro');
    expect(rows.map((r) => r.state)).toEqual(['stopped', 'stopped']);
  });
});
