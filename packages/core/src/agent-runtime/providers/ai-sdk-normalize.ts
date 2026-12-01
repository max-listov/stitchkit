/**
 * Values an AI SDK model or tool hands back, read into the agent model's own types:
 * JSON values, provider options, provider file references and file data. The other
 * direction — agent model types written out for the SDK — is `ai-sdk-convert.ts`.
 */
import type {
  AgentModelFileData,
  AgentModelJsonValue,
  AgentModelProviderOptions,
} from '../../agent-parts/model';
import { isRecord } from '../../internal/typed';

export function toAgentJsonValue(value: unknown): AgentModelJsonValue {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  ) {
    return value;
  }
  if (Array.isArray(value)) return value.map(toAgentJsonValue);
  if (isRecord(value)) {
    const nested: Record<string, AgentModelJsonValue> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) nested[k] = toAgentJsonValue(v);
    }
    return nested;
  }
  return String(value);
}

export function toAgentProviderOptions(raw: unknown): AgentModelProviderOptions | undefined {
  if (!isRecord(raw)) return undefined;
  const out: Record<string, Record<string, AgentModelJsonValue>> = {};
  for (const [ns, entry] of Object.entries(raw)) {
    if (!isRecord(entry)) continue;
    const inner: Record<string, AgentModelJsonValue> = {};
    for (const [k, v] of Object.entries(entry)) {
      if (v !== undefined) inner[k] = toAgentJsonValue(v);
    }
    out[ns] = inner;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function normalizeProviderReference(raw: unknown): Record<string, string> | undefined {
  if (typeof raw === 'string' && raw.length > 0) return { default: raw };
  if (!isRecord(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (k !== 'type' && typeof v === 'string') out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function toOwnedBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

export function normalizeExternalFileData(raw: unknown): AgentModelFileData | undefined {
  if (raw instanceof Uint8Array) return { type: 'data', data: toOwnedBytes(raw) };
  if (raw instanceof ArrayBuffer) return { type: 'data', data: new Uint8Array(raw) };
  if (raw instanceof URL) return { type: 'url', url: raw };
  if (typeof raw === 'string') return { type: 'data', data: raw };
  if (!isRecord(raw)) return undefined;
  if (raw.type === 'data') {
    if (raw.data instanceof Uint8Array) return { type: 'data', data: toOwnedBytes(raw.data) };
    if (raw.data instanceof ArrayBuffer)
      return { type: 'data', data: new Uint8Array(raw.data) };
    if (typeof raw.data === 'string') return { type: 'data', data: raw.data };
    return undefined;
  }
  if (raw.type === 'url') {
    if (raw.url instanceof URL) {
      return {
        type: 'url',
        url: raw.url,
        ...(typeof raw.originalUrl === 'string' && { originalUrl: raw.originalUrl }),
      };
    }
    if (typeof raw.url === 'string') {
      return URL.canParse(raw.url)
        ? { type: 'url', url: new URL(raw.url), originalUrl: raw.url }
        : undefined;
    }
    return undefined;
  }
  if (raw.type === 'reference') {
    const reference = normalizeProviderReference(raw.reference);
    return reference ? { type: 'reference', reference } : undefined;
  }
  if (raw.type === 'text' && typeof raw.text === 'string') {
    return { type: 'text', text: raw.text };
  }
  const bareReference = normalizeProviderReference(raw);
  return bareReference ? { type: 'reference', reference: bareReference } : undefined;
}
