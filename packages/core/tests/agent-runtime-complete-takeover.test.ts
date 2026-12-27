/**
 * A completion nobody reads part by part shows nothing of an answer that broke, so a spare model
 * takes it over at any point before the result. One that is read keeps the model that spoke first.
 */
import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import {
  type AgentModelDriver,
  type AgentModelStreamPart,
  AgentProviderError,
  AgentProviderStreamCutError,
  AgentRetryExhaustedError,
  AgentStructuredOutputError,
  completeObject,
  completeText,
  streamComplete,
} from '../src/entrypoints/agent-runtime';
import { defineAgentTool } from '../src/entrypoints/tools';
import { instanceOf } from './support/narrow';

type FinishReason = Extract<AgentModelStreamPart, { type: 'finish' }>['finishReason'];

const usage = (output: number) => ({
  inputTokens: { value: 10, provenance: 'provider-reported' as const },
  outputTokens: { value: output, provenance: 'provider-reported' as const },
});
const text = (delta: string): AgentModelStreamPart => ({
  type: 'text-delta',
  id: 't',
  delta,
});
const finish = (
  output: number,
  finishReason: FinishReason = 'stop',
): AgentModelStreamPart => ({ type: 'finish', finishReason, usage: usage(output) });
const callPing: AgentModelStreamPart = {
  type: 'tool-call',
  toolCallId: 'c1',
  toolName: 'ping',
  input: '{}',
};

/** A model that gives one list of parts per call; past the last list it repeats it. */
function model(modelId: string, ...calls: (readonly AgentModelStreamPart[])[]) {
  const seen: { readonly roles: readonly string[] }[] = [];
  const driver: AgentModelDriver = {
    provider: 'test',
    modelId,
    async stream(request) {
      const parts = calls[Math.min(seen.length, calls.length - 1)] ?? [];
      seen.push({ roles: request.messages.map((message) => message.role) });
      return {
        parts: (async function* (): AsyncGenerator<AgentModelStreamPart> {
          yield* parts;
        })(),
      };
    },
  };
  return { driver, seen };
}

const schema = z.strictObject({ city: z.string() });
const good = [text('{"city":"Oslo"}'), finish(3)];

function pingTool() {
  let runs = 0;
  return {
    runs: () => runs,
    tools: {
      ping: defineAgentTool({
        description: 'ping',
        input: z.strictObject({}),
        execute: async () => {
          runs += 1;
          return { pong: true };
        },
      }),
    },
  };
}

describe('a spare model takes over an answer nobody has seen', () => {
  const refused: readonly [string, readonly AgentModelStreamPart[], string][] = [
    ['an object of another shape', [text('{"town":1}'), finish(5)], 'schema-mismatch'],
    ['no JSON', [text('Oslo, I think'), finish(5)], 'invalid-json'],
    ['a truncated object', [text('{"ci'), finish(5, 'length')], 'truncated'],
    ['a filtered answer', [text('{'), finish(5, 'content-filter')], 'content-filter'],
    ['nothing', [finish(5)], 'empty'],
  ];
  for (const [name, parts, reason] of refused) {
    test(`completeObject asks the spare when the first model gives ${name}`, async () => {
      const spare = model('m/two', good);
      const discarded: unknown[] = [];
      const steps: (string | undefined)[] = [];
      const result = await completeObject({
        driver: model('m/one', parts).driver,
        fallback: { drivers: [spare.driver] },
        schema,
        prompt: 'where',
        onStepFinish: (step) => {
          steps.push(step.model?.modelId);
        },
        onAttemptDiscarded: ({ model: failed, error, reason: failure, usage: spent }) => {
          const refusal = instanceOf(error, AgentStructuredOutputError);
          discarded.push([
            failed?.modelId,
            failure,
            refusal.reason,
            spent?.outputTokens.value,
          ]);
        },
      });
      expect(result.object).toEqual({ city: 'Oslo' });
      expect(discarded).toEqual([['m/one', 'unknown', reason, 5]]);
      expect(steps).toEqual(['m/two']);
      expect(result.usage.outputTokens.value).toBe(8);
      expect(spare.seen).toEqual([{ roles: ['user'] }]);
    });
  }

  test('the last model with an unusable object ends the call as before, with every cost', async () => {
    const error = await completeObject({
      driver: model('m/one', [text('nope'), finish(5)]).driver,
      fallback: { drivers: [model('m/two', [text('{"town":1}'), finish(7)]).driver] },
      schema,
      prompt: 'where',
    }).catch((caught: unknown) => caught);
    const refusal = instanceOf(error, AgentStructuredOutputError);
    expect(refusal.reason).toBe('schema-mismatch');
    expect(refusal.steps.map((step) => step.model?.modelId)).toEqual(['m/two']);
    expect(refusal.usage.outputTokens.value).toBe(12);
  });

  const broken: readonly [string, readonly AgentModelStreamPart[]][] = [
    ['ends without finish', [text('{"city":')]],
    [
      'reports an error',
      [
        text('{"city":'),
        {
          type: 'error',
          error: new AgentProviderError('cut', {
            provider: 'test',
            failureReason: 'stream-cut',
          }),
        },
      ],
    ],
  ];
  for (const [name, parts] of broken) {
    test(`both take the spare when the stream ${name} in mid-answer`, async () => {
      const text_ = await completeText({
        driver: model('m/one', parts).driver,
        fallback: { drivers: [model('m/two', [text('Oslo'), finish(1)]).driver] },
        prompt: 'where',
      });
      expect(text_.text).toBe('Oslo');
      const object = await completeObject({
        driver: model('m/one', parts).driver,
        fallback: { drivers: [model('m/two', good).driver] },
        schema,
        prompt: 'where',
      });
      expect(object.object).toEqual({ city: 'Oslo' });
    });
  }

  test('a failure after a tool ran goes on from that step and never runs the tool again', async () => {
    const ping = pingTool();
    const spare = model('m/two', good);
    const result = await completeObject({
      driver: model(
        'm/one',
        [callPing, finish(1, 'tool-calls')],
        [text('nope'), finish(5)],
      ).driver,
      fallback: { drivers: [spare.driver] },
      tools: ping.tools,
      maxSteps: 4,
      schema,
      prompt: 'where',
    });
    expect(ping.runs()).toBe(1);
    expect(spare.seen).toEqual([{ roles: ['user', 'assistant', 'tool'] }]);
    expect(result.steps.map((step) => step.model?.modelId)).toEqual(['m/one', 'm/two']);
    expect(result.usage.outputTokens.value).toBe(9);
  });

  test('a model that failed is not asked again on a later step', async () => {
    const ping = pingTool();
    const first = model('m/one', [text('half')]);
    const second = model('m/two', [callPing, finish(1, 'tool-calls')], [text('half')]);
    const third = model('m/three', [text('done'), finish(1)]);
    const result = await completeText({
      driver: first.driver,
      fallback: { drivers: [second.driver, third.driver] },
      tools: ping.tools,
      maxSteps: 4,
      prompt: 'hi',
    });
    expect(result.text).toBe('done');
    expect([first.seen.length, second.seen.length, third.seen.length]).toEqual([1, 2, 1]);
  });

  test('a call whose provider tool already acted is not given to a spare', async () => {
    const spare = model('m/two', good);
    const error = await completeObject({
      driver: model('m/one', [
        {
          type: 'tool-call',
          toolCallId: 'p1',
          toolName: 'web_search',
          input: '{}',
          providerExecuted: true,
        },
        text('nope'),
        finish(5),
      ]).driver,
      fallback: { drivers: [spare.driver] },
      schema,
      prompt: 'where',
    }).catch((caught: unknown) => caught);
    expect(instanceOf(error, AgentStructuredOutputError).reason).toBe('invalid-json');
    expect(spare.seen).toEqual([]);
  });

  test('an answer that is read part by part stays with the model that spoke first', async () => {
    const spare = model('m/two', good);
    const cut = [text('{"city":')];
    const fallback = { drivers: [spare.driver] };
    const heard: string[] = [];
    const errors = [
      await streamComplete({
        driver: model('m/one', cut).driver,
        fallback,
        prompt: 'where',
        parts: 'ignore',
      }).result.catch((caught: unknown) => caught),
      await completeText({
        driver: model('m/one', cut).driver,
        fallback,
        prompt: 'where',
        onPart: (part) => {
          if (part.type === 'text-delta') heard.push(part.delta);
        },
      }).catch((caught: unknown) => caught),
    ];
    for (const error of errors) instanceOf(error, AgentProviderStreamCutError);
    expect(heard).toEqual(['{"city":']);
    expect(spare.seen).toEqual([]);
  });

  test('every model cut in mid-answer is named in the failure', async () => {
    const error = await completeText({
      driver: model('m/one', [text('a')]).driver,
      fallback: { drivers: [model('m/two', [text('b')]).driver] },
      prompt: 'hi',
    }).catch((caught: unknown) => caught);
    expect(
      instanceOf(error, AgentRetryExhaustedError).attempts.map((attempt) => [
        attempt.model?.modelId,
        attempt.failure.reason,
      ]),
    ).toEqual([
      ['m/one', 'stream-cut'],
      ['m/two', 'stream-cut'],
    ]);
  });

  test('firstPartTimeoutMs moves a silent later step to the spare', async () => {
    const ping = pingTool();
    let calls = 0;
    const silent: AgentModelDriver = {
      provider: 'test',
      modelId: 'm/one',
      stream(request, signal) {
        calls += 1;
        return calls === 1
          ? model('m/one', [callPing, finish(1, 'tool-calls')]).driver.stream(
              request,
              signal,
            )
          : new Promise(() => undefined);
      },
    };
    const result = await completeText({
      driver: silent,
      fallback: {
        firstPartTimeoutMs: 30,
        drivers: [model('m/two', [text('done'), finish(1)]).driver],
      },
      tools: ping.tools,
      maxSteps: 3,
      idleTimeoutMs: 5_000,
      prompt: 'hi',
    });
    expect(result.text).toBe('done');
    expect(ping.runs()).toBe(1);
  });
});
