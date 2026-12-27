import {
  AgentMessageSchema,
  AgentRunSchema,
  type AgentRuntimeStore,
} from '../../src/entrypoints/agent-runtime';

const timestamp = '2026-08-22T00:00:00.000Z';

/** Puts one answered turn into `conversation-1`: `input-N` and `assistant-N`. */
export async function appendCompletedTurn(
  store: AgentRuntimeStore,
  index: number,
): Promise<void> {
  const input = AgentMessageSchema.parse({
    schemaVersion: 1,
    id: `input-${index}`,
    conversationId: 'conversation-1',
    role: 'user',
    status: 'committed',
    parts: [{ type: 'text', text: `question ${index}` }],
    createdAt: timestamp,
    updatedAt: timestamp,
  });
  const run = AgentRunSchema.parse({
    schemaVersion: 1,
    id: `run-${index}`,
    conversationId: 'conversation-1',
    inputMessageIds: [input.id],
    assistantMessageId: `assistant-${index}`,
    state: 'queued',
    revision: 0,
    createdAt: timestamp,
    updatedAt: timestamp,
  });
  await store.acceptInputAndAssignRun({ idempotencyKey: `request-${index}`, input, run });
  const acquired = await store.acquireRun({
    conversationId: 'conversation-1',
    runId: run.id,
    expectedRevision: 0,
    ownerId: 'test-runtime',
  });
  if (acquired.outcome !== 'applied') throw new Error('fixture run was not acquired');
  const current = acquired.snapshot.runs.find((candidate) => candidate.id === run.id);
  if (!current) throw new Error('fixture run missing');
  await store.commitRunTerminal({
    conversationId: 'conversation-1',
    runId: run.id,
    expectedRevision: current.revision,
    ownerId: 'test-runtime',
    assistant: AgentMessageSchema.parse({
      schemaVersion: 1,
      id: run.assistantMessageId,
      conversationId: 'conversation-1',
      runId: run.id,
      role: 'assistant',
      status: 'completed',
      parts: [{ type: 'text', text: `answer ${index}` }],
      createdAt: timestamp,
      updatedAt: timestamp,
    }),
    reason: 'success',
  });
}
