import type { MockLanguageModelV4 } from 'ai/test';

type Streamed = Awaited<ReturnType<MockLanguageModelV4['doStream']>>['stream'];

/** One part of what a mocked AI SDK model streams; the AI SDK exports no name for it. */
export type ModelStreamPart =
  Streamed extends ReadableStream<infer TPart> ? TPart : never;
