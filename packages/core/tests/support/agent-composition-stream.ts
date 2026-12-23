import { createSocketIOClient } from '../../src/browser/socket-io';
import { createAgentController } from '../../src/entrypoints/agent-runtime/browser';
import { bindAgentHarnessRealtime } from '../../src/entrypoints/agent-runtime/realtime';
import { createServer } from '../../src/server/bun';
import { createSocketIOServer } from '../../src/server/socket-io';
import { compositionHarness, eventually } from './agent-composition';

/** A harness whose model waits on `gate`, then streams `deltas` text deltas. */
export function streamingHarness(deltas: number, gate: Promise<void>) {
  return compositionHarness({
    models: {
      resolve: () => ({
        descriptor: {
          provider: 'fixture',
          modelId: 'streaming',
          contextWindow: 8_000,
          capabilities: [],
        },
        driver: {
          provider: 'fixture',
          modelId: 'streaming',
          async stream() {
            await gate;
            return {
              parts: {
                async *[Symbol.asyncIterator]() {
                  yield { type: 'text-start', id: 'answer' };
                  for (let index = 0; index < deltas; index += 1) {
                    yield { type: 'text-delta', id: 'answer', delta: 'x' };
                  }
                  yield { type: 'text-end', id: 'answer' };
                  yield {
                    type: 'finish',
                    finishReason: 'stop',
                    usage: {
                      inputTokens: { value: 1, provenance: 'provider-reported' },
                      outputTokens: { value: 1, provenance: 'provider-reported' },
                    },
                  };
                },
              },
            };
          },
        },
      }),
    },
  });
}

export async function streamingSession(
  deltas: number,
  onAuthorize: (
    source: string,
    binding: { revoke(id: string): void },
  ) => void | Promise<void>,
  afterSubmit?: (binding: { revoke(id: string): void }, open: () => void) => void,
) {
  const gate = Promise.withResolvers<void>();
  const harness = streamingHarness(deltas, gate.promise);
  const socket = await createSocketIOServer({});
  const operations: string[] = [];
  const reported: unknown[] = [];
  const binding = bindAgentHarnessRealtime(harness, socket, {
    authorize: ({ request, source }) => {
      operations.push(`${source}:${request.operation}`);
      const pending = onAuthorize(source, binding);
      return pending
        ? pending.then(() => ({ context: { owner: 'alice' } }))
        : { context: { owner: 'alice' } };
    },
    onError: (error) => reported.push(error),
  });
  const server = createServer({ port: 0, socket });
  const transport = createSocketIOClient({
    url: `http://localhost:${server.port}`,
    transports: ['websocket'],
  });
  const controller = createAgentController({
    transport,
    conversationId: 'alice',
    access: 'control',
  });
  transport.connect();
  await eventually(() => controller.getSnapshot().status === 'ready');
  await controller.request({
    operation: 'submit',
    idempotencyKey: 'input',
    parts: [{ type: 'text', text: 'hello' }],
  });
  if (afterSubmit) {
    // The run is paused inside the model: the controller's own refreshes are over.
    await eventually(
      () =>
        controller
          .getSnapshot()
          .view.conversations.alice?.snapshot?.runs.some(
            (run) => run.state === 'running',
          ) ?? false,
      5_000,
    );
    afterSubmit(binding, gate.resolve);
  } else gate.resolve();
  return {
    controller,
    operations,
    reported,
    async stop() {
      transport.disconnect();
      await controller.close();
      binding.close();
      await harness.close();
      await server.shutdown({ gracePeriodMs: 0 });
    },
  };
}
