/** AI SDK tool sets adapted into peer-free agent tools, and their outputs normalized. → ADR 0336. */
import { asSchema, type ToolSet } from 'ai';
import {
  AgentCacheControlSchema,
  type AgentToolModelContentPart,
  type AgentToolModelOutput,
  AgentToolModelOutputSchema,
} from '../../agent-parts/model';
import { describeJsonRefusal, projectJson } from '../../internal/json-stringify';
import { isRecord } from '../../internal/typed';
import { runWithCompatToolCallContext } from '../../tools/agent-call-context';
import { AgentToolError } from '../../tools/agent-tool-error';
import type { AgentTool, AgentToolSet } from '../../tools/agent-tools';
import type { ToolPresentationSchema } from '../../tools/schema/flatten';
import { toAiSdkModelMessages } from './ai-sdk-convert';
import {
  normalizeExternalFileData,
  normalizeProviderReference,
  toAgentJsonValue,
  toAgentProviderOptions,
} from './ai-sdk-normalize';

/** `raw` as `JSON.stringify` writes it, `''` for what it writes as nothing; never throws. */
function jsonText(raw: unknown): string {
  if (raw === undefined || typeof raw === 'function' || typeof raw === 'symbol')
    return '';
  return JSON.stringify(toAgentJsonValue(raw));
}

/**
 * Normalize external AI SDK `ToolResultOutput` (including deprecated legacy content part
 * shapes emitted by third-party AI SDK tools) into canonical peer-free `AgentToolModelOutput`.
 */
function normalizeExternalToolOutput(raw: unknown): AgentToolModelOutput {
  const direct = AgentToolModelOutputSchema.safeParse(raw);
  if (direct.success) return direct.data;
  if (!isRecord(raw) || typeof raw.type !== 'string') {
    return { type: 'text', value: jsonText(raw) };
  }
  const topOpts = toAgentProviderOptions(raw.providerOptions);
  const parsedCc = AgentCacheControlSchema.safeParse(raw.cacheControl);
  const topFields = {
    ...(topOpts && { providerOptions: topOpts }),
    ...(parsedCc.success && { cacheControl: parsedCc.data }),
  };
  if (
    (raw.type === 'text' || raw.type === 'error-text') &&
    typeof raw.value === 'string'
  ) {
    return { type: raw.type, value: raw.value, ...topFields };
  }
  if ((raw.type === 'json' || raw.type === 'error-json') && 'value' in raw) {
    // What the model reads must be what a later turn reads: JSON as `JSON.stringify` writes it,
    // and a value it cannot write fails the call rather than reaching the model as a stand-in.
    const value = projectJson(raw.value);
    if (!value.ok) {
      throw new AgentToolError({
        message: `toModelOutput value cannot be sent as JSON: ${describeJsonRefusal(value.refusal)}`,
      });
    }
    return { type: raw.type, value: value.value, ...topFields };
  }
  if (raw.type === 'execution-denied') {
    return {
      type: 'execution-denied',
      ...(typeof raw.reason === 'string' && { reason: raw.reason }),
      ...topFields,
    };
  }
  if (raw.type !== 'content' || !Array.isArray(raw.value)) {
    return { type: 'text', value: jsonText(raw) };
  }
  const parts: AgentToolModelContentPart[] = [];
  for (const entry of raw.value) {
    if (!isRecord(entry) || typeof entry.type !== 'string') continue;
    const providerOptions = toAgentProviderOptions(entry.providerOptions);
    const optField = providerOptions ? { providerOptions } : {};
    if (entry.type === 'text' && typeof entry.text === 'string') {
      parts.push({ type: 'text', text: entry.text, ...optField });
    } else if (entry.type === 'custom') {
      parts.push({ type: 'custom', ...optField });
    } else if (
      (entry.type === 'file' || entry.type === 'media') &&
      typeof entry.mediaType === 'string'
    ) {
      const data = normalizeExternalFileData(entry.data);
      if (data) {
        parts.push({
          type: 'file',
          data,
          mediaType: entry.mediaType,
          ...(typeof entry.filename === 'string' && { filename: entry.filename }),
          ...optField,
        });
      }
    } else if (
      (entry.type === 'file-data' || entry.type === 'image-data') &&
      typeof entry.data === 'string' &&
      typeof entry.mediaType === 'string'
    ) {
      parts.push({
        type: 'file',
        data: { type: 'data', data: entry.data },
        mediaType: entry.mediaType,
        ...(typeof entry.filename === 'string' && { filename: entry.filename }),
        ...optField,
      });
    } else if (
      (entry.type === 'file-url' || entry.type === 'image-url') &&
      typeof entry.url === 'string' &&
      URL.canParse(entry.url)
    ) {
      const mediaType =
        entry.type === 'image-url'
          ? 'image/*'
          : typeof entry.mediaType === 'string'
            ? entry.mediaType
            : 'application/octet-stream';
      parts.push({
        type: 'file',
        data: { type: 'url', url: new URL(entry.url), originalUrl: entry.url },
        mediaType,
        ...optField,
      });
    } else if (entry.type === 'file-id' || entry.type === 'image-file-id') {
      const reference = normalizeProviderReference(entry.fileId);
      if (reference) {
        parts.push({
          type: 'file',
          data: { type: 'reference', reference },
          mediaType:
            entry.type === 'image-file-id' ? 'image/*' : 'application/octet-stream',
          ...optField,
        });
      }
    } else if (entry.type === 'file-reference' || entry.type === 'image-file-reference') {
      const reference = normalizeProviderReference(entry.providerReference);
      if (reference) {
        parts.push({
          type: 'file',
          data: { type: 'reference', reference },
          mediaType:
            entry.type === 'image-file-reference'
              ? 'image/*'
              : 'application/octet-stream',
          ...optField,
        });
      }
    }
  }
  return AgentToolModelOutputSchema.parse({
    type: 'content',
    value: parts,
    ...topFields,
  });
}

/**
 * Adapt an AI SDK `ToolSet` into a peer-free `AgentToolSet`.
 *
 * Refuses provider-defined tools (`type: 'provider'`) loudly and normalizes external AI SDK
 * tool outputs into canonical `{ type: 'file', data, mediaType }` parts. → ADR 0336.
 */
export async function fromAiSdkTools(toolSet: ToolSet): Promise<AgentToolSet> {
  const result: AgentToolSet = {};
  for (const [name, sdkTool] of Object.entries(toolSet)) {
    if (sdkTool.type === 'provider') {
      throw new TypeError(
        `fromAiSdkTools does not support provider-defined tool "${name}" (type: "provider")`,
      );
    }
    const schema = asSchema(sdkTool.inputSchema);
    const resolvedSchema = await schema.jsonSchema;
    const inputSchema: ToolPresentationSchema = isRecord(resolvedSchema)
      ? { ...resolvedSchema }
      : {};
    const description =
      typeof sdkTool.description === 'string'
        ? sdkTool.description
        : typeof sdkTool.description === 'function'
          ? sdkTool.description({ context: undefined })
          : undefined;
    const { execute, needsApproval, onInputAvailable, toModelOutput } = sdkTool;
    const providerOptions = toAgentProviderOptions(sdkTool.providerOptions);

    const adapted: AgentTool = {
      ...(description !== undefined && { description }),
      inputSchema,
      ...(sdkTool.strict !== undefined && { strict: sdkTool.strict }),
      ...(providerOptions && { providerOptions }),
      parseInput: async (value: unknown) => {
        if (!schema.validate) return { ok: true, value };
        const checked = await schema.validate(value);
        return checked.success
          ? { ok: true, value: checked.value }
          : { ok: false, error: checked.error };
      },
      ...(execute && {
        execute(input, call) {
          const invoke = () =>
            execute.call(sdkTool, input, {
              toolCallId: call.toolCallId,
              messages: toAiSdkModelMessages(call.messages),
              abortSignal: call.abortSignal,
              context: undefined,
            });
          return call.durability !== undefined || call.reportProgress !== undefined
            ? runWithCompatToolCallContext(call, invoke)
            : invoke();
        },
      }),
      ...(needsApproval !== undefined && {
        needsApproval:
          typeof needsApproval === 'function'
            ? (input, call) =>
                needsApproval.call(sdkTool, input, {
                  toolCallId: call.toolCallId,
                  messages: toAiSdkModelMessages(call.messages),
                  context: undefined,
                })
            : needsApproval,
      }),
      ...(onInputAvailable && {
        onInputAvailable(opts) {
          return onInputAvailable.call(sdkTool, {
            input: opts.input,
            toolCallId: opts.toolCallId,
            messages: toAiSdkModelMessages(opts.messages),
            abortSignal: opts.abortSignal,
            context: undefined,
          });
        },
      }),
      ...(toModelOutput && {
        async toModelOutput(opts): Promise<AgentToolModelOutput> {
          const raw = await toModelOutput.call(sdkTool, opts);
          return normalizeExternalToolOutput(raw);
        },
      }),
    };
    result[name] = adapted;
  }
  return result;
}
