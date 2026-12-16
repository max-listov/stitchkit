import { describe, expect, test } from 'bun:test';
import { roomScenarios } from '../examples/realtime/room-scenarios';
import { createRealtimeClient } from '../src/browser/socket-io';

describe('a room on a real Socket.IO connection', () => {
  for (const scenario of roomScenarios) {
    test(`${scenario.id}: ${scenario.expected}`, async () => {
      expect(await scenario.run({ createClient: createRealtimeClient })).toBeDefined();
    }, 30_000);
  }
});
