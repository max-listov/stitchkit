import { describe, expect, test } from 'bun:test';
import { AgentSnapshotSchema } from 'stitchkit/agent-runtime';
import { projectAgentTuiTranscript } from '../src/transcript';

describe('Agent TUI transcript projection', () => {
  test('renders a canonical error envelope as failure even when transport succeeded', () => {
    const at = '2026-08-30T00:00:00.000Z';
    const snapshot = AgentSnapshotSchema.parse({
      schemaVersion: 1,
      conversationId: 'main',
      version: 1,
      runs: [],
      messages: [
        {
          schemaVersion: 1,
          id: 'tool-message',
          conversationId: 'main',
          role: 'tool',
          status: 'completed',
          createdAt: at,
          updatedAt: at,
          parts: [
            {
              type: 'tool-result',
              callId: 'call-1',
              toolName: 'search_files',
              outcome: 'success',
              output: { error: 'INTERNAL_SERVER_ERROR' },
            },
          ],
        },
      ],
    });
    expect(projectAgentTuiTranscript(snapshot)[0]).toMatchObject({
      tone: 'danger',
      text: '× search_files {"error":"INTERNAL_SERVER_ERROR"}',
    });
  });

  test('keeps multimodal files visible and bounds long tool output', () => {
    const at = '2026-08-30T00:00:00.000Z';
    const snapshot = AgentSnapshotSchema.parse({
      schemaVersion: 1,
      conversationId: 'main',
      version: 1,
      runs: [],
      messages: [
        {
          schemaVersion: 1,
          id: 'assistant-message',
          conversationId: 'main',
          role: 'assistant',
          status: 'completed',
          createdAt: at,
          updatedAt: at,
          parts: [
            {
              type: 'file',
              reference: 'artifact://generated-preview',
              filename: 'preview.png',
              mediaType: 'image/png',
            },
            {
              type: 'tool-result',
              callId: 'call-2',
              toolName: 'read_output',
              outcome: 'success',
              output: { text: 'x'.repeat(1_000) },
            },
          ],
        },
      ],
    });
    const transcript = projectAgentTuiTranscript(snapshot);
    expect(transcript[0]?.text).toBe('File · preview.png');
    expect(transcript[1]?.text.startsWith('✓ read_output ')).toBe(true);
    expect(transcript[1]?.text.endsWith('…')).toBe(true);
    expect(transcript[1]?.text.length).toBeLessThan(390);
  });

  test('renders tool-input-request and answered/cancelled tool-input-response parts', () => {
    const at = '2026-12-06T00:00:00.000Z';
    const snapshot = AgentSnapshotSchema.parse({
      schemaVersion: 1,
      conversationId: 'main',
      version: 2,
      runs: [],
      messages: [
        {
          schemaVersion: 1,
          id: 'assistant-input',
          conversationId: 'main',
          role: 'assistant',
          status: 'completed',
          createdAt: at,
          updatedAt: at,
          parts: [
            {
              type: 'tool-input-request',
              inputId: 'inp-1',
              callId: 'call-1',
              prompt: 'Pick environment',
            },
          ],
        },
        {
          schemaVersion: 1,
          id: 'tool-input',
          conversationId: 'main',
          role: 'tool',
          status: 'committed',
          createdAt: at,
          updatedAt: at,
          parts: [
            {
              type: 'tool-input-response',
              inputId: 'inp-1',
              answer: { text: 'staging' },
            },
            {
              type: 'tool-input-response',
              inputId: 'inp-2',
              answer: { cancelled: true, text: 'not now' },
            },
          ],
        },
      ],
    });
    const transcript = projectAgentTuiTranscript(snapshot);
    expect(transcript.map((entry) => entry.text)).toEqual([
      'Input required: Pick environment',
      'Input provided: staging',
      'Input cancelled: not now',
    ]);
  });
});
