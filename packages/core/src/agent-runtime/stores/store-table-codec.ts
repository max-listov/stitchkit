import type { AgentMessage, AgentRun } from '../schemas';
import { isActiveRunState } from './store-driver-contract';

/** Lossless bidirectional encoder for a storage column value. */
export interface AgentStorageCodec<VALUE, STORED> {
  encode(value: VALUE): STORED;
  decode(stored: STORED): VALUE;
}

/** Encode an arbitrary runtime identifier as base64url for constrained string columns. */
export function encodeAgentStorageId(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64url');
}

/** Decode a base64url runtime identifier back to its original string. */
export function decodeAgentStorageId(stored: string): string {
  return Buffer.from(stored, 'base64url').toString('utf8');
}

/** Base64url codec for arbitrary runtime record identifiers (`runId`, `seedKey`, …). */
export const base64UrlAgentRecordIdCodec: AgentStorageCodec<string, string> = {
  encode: encodeAgentStorageId,
  decode: decodeAgentStorageId,
};

/** Encode a JSON-serializable runtime payload as base64url text. */
export function encodeAgentStoragePayload(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

/** Decode a base64url JSON payload back to its parsed value. */
export function decodeAgentStoragePayload(stored: string): unknown {
  return JSON.parse(Buffer.from(stored, 'base64url').toString('utf8'));
}

/** Base64url JSON codec for storing runtime payloads in text columns. */
export const base64UrlAgentPayloadCodec: AgentStorageCodec<unknown, string> = {
  encode: encodeAgentStoragePayload,
  decode: decodeAgentStoragePayload,
};

/** Plain JSON text codec for storing event or record payloads in string columns. */
export const jsonStringAgentPayloadCodec: AgentStorageCodec<unknown, string> = {
  encode: (value) => JSON.stringify(value),
  decode: (stored) => JSON.parse(stored),
};

/** Inputs used to derive an {@link AgentMessage} status from an application message row. */
export interface DeriveAgentMessageStatusInput {
  readonly role: AgentMessage['role'];
  readonly storedStatus?: 'streaming' | 'completed' | 'error';
  readonly terminalReason?: string;
  readonly runState?: AgentRun['state'];
}

/**
 * Derive the runtime message status from an application message row and its
 * associated run state.
 *
 * Non-assistant rows are always `'committed'`. An assistant row marked
 * `'streaming'` remains `'streaming'` only while its run is still active;
 * once the run has ended without updating the row, it resolves to `'failed'`.
 */
export function deriveAgentMessageStatus(
  input: DeriveAgentMessageStatusInput,
): AgentMessage['status'] {
  if (input.role !== 'assistant') return 'committed';
  const activeRun = input.runState !== undefined && isActiveRunState(input.runState);
  if (input.terminalReason === 'interrupted') return 'interrupted';
  if (input.storedStatus === 'error') return 'failed';
  if (input.storedStatus === 'streaming') return activeRun ? 'streaming' : 'failed';
  if (input.storedStatus === 'completed') return 'completed';
  return activeRun ? 'streaming' : 'committed';
}
