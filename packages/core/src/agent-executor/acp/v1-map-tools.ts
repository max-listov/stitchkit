import { z } from 'zod';
import type { AgentProviderEnvelope } from '../../agent-parts/parts';
import { nonEmptyString } from '../session-primitives';
import type { ExecutorDelta } from '../vocabulary';
import type { AcpSessionUpdate, AcpToolLocation } from './v1-protocol';

/** Bound retained terminal tool-call ids per track so long-lived external tracks stay finite. */
export const MAX_TERMINAL_TOOL_CALLS = 1024;

export interface AcpTrackedToolState {
  toolName: string;
  input: z.infer<ReturnType<typeof z.json>>;
  title?: string;
  kind?: string;
  locations?: readonly AcpToolLocation[];
}

/** Per-turn or external tool-call tracking state carried on `AcpUpdateTrack`. */
export interface AcpToolTrack {
  lastKind?: string;
  toolNames: Map<string, string>;
  toolStates?: Map<string, AcpTrackedToolState>;
  terminalToolCalls?: Set<string>;
}

const raw = (type: 'tool_call' | 'tool_call_update') => ({ source: 'acp', type });

function normalizeLocations(
  locations: readonly AcpToolLocation[] | undefined,
): Array<{ path: string; line?: number; column?: number }> | undefined {
  if (!locations || locations.length === 0) return undefined;
  return locations.map((loc) => ({
    path: loc.path,
    ...(typeof loc.line === 'number' && { line: loc.line }),
    ...(typeof loc.column === 'number' && { column: loc.column }),
  }));
}

function buildToolProviderEnvelope(meta: {
  title?: string;
  kind?: string;
  locations?: readonly AcpToolLocation[];
  status?: string;
}): AgentProviderEnvelope | undefined {
  const locations = normalizeLocations(meta.locations);
  if (
    meta.title === undefined &&
    meta.kind === undefined &&
    locations === undefined &&
    meta.status === undefined
  ) {
    return undefined;
  }
  return {
    schemaVersion: 1,
    provider: 'acp',
    data: {
      ...(meta.title !== undefined && { title: meta.title }),
      ...(meta.kind !== undefined && { kind: meta.kind }),
      ...(locations !== undefined && { locations }),
      ...(meta.status !== undefined && { status: meta.status }),
    },
  };
}

function ensureToolStates(
  track: AcpToolTrack | undefined,
): Map<string, AcpTrackedToolState> | undefined {
  if (track === undefined) return undefined;
  track.toolStates ??= new Map();
  return track.toolStates;
}

function isTerminalToolStatus(
  status: string | undefined,
): status is 'completed' | 'failed' {
  return status === 'completed' || status === 'failed';
}

function recordOpenToolCall(
  track: AcpToolTrack | undefined,
  callId: string,
  explicitCallId: string | undefined,
  state: AcpTrackedToolState,
): void {
  if (track === undefined) return;
  if (explicitCallId !== undefined) track.terminalToolCalls?.delete(explicitCallId);
  track.lastKind = 'tool';
  track.toolNames.set(callId, state.toolName);
  ensureToolStates(track)?.set(callId, state);
}

function markToolCallTerminal(
  track: AcpToolTrack | undefined,
  callId: string,
  explicitCallId: string | undefined,
): void {
  if (track === undefined) return;
  track.toolStates?.delete(callId);
  if (explicitCallId === undefined) return;
  track.terminalToolCalls ??= new Set();
  const terminal = track.terminalToolCalls;
  if (terminal.has(explicitCallId)) return;
  if (terminal.size >= MAX_TERMINAL_TOOL_CALLS) {
    const oldest = terminal.values().next().value;
    if (oldest !== undefined) terminal.delete(oldest);
  }
  terminal.add(explicitCallId);
}

function buildToolCallDelta(input: {
  turnId: string;
  kind: 'tool_call' | 'tool_call_update';
  callId: string;
  toolName: string;
  input: z.infer<ReturnType<typeof z.json>>;
  provider: AgentProviderEnvelope | undefined;
}): ExecutorDelta {
  return {
    type: 'tool-call',
    turnId: input.turnId,
    itemId: `call:${input.callId}`,
    raw: raw(input.kind),
    callId: input.callId,
    toolName: input.toolName,
    input: input.input,
    ...(input.provider !== undefined && { provider: input.provider }),
  };
}

function buildToolResultDelta(input: {
  turnId: string;
  kind: 'tool_call' | 'tool_call_update';
  callId: string;
  toolName: string;
  status: 'completed' | 'failed';
  output: unknown;
  provider: AgentProviderEnvelope | undefined;
}): ExecutorDelta {
  return {
    type: 'tool-result',
    turnId: input.turnId,
    itemId: `result:${input.callId}`,
    raw: raw(input.kind),
    callId: input.callId,
    toolName: input.toolName,
    outcome: input.status === 'completed' ? 'success' : 'error',
    ...(input.output !== undefined && { output: z.json().parse(input.output) }),
    ...(input.provider !== undefined && { provider: input.provider }),
  };
}

/**
 * Map an ACP `tool_call` update into executor deltas. When the call arrives already in a
 * terminal status (`completed` or `failed`), emit `[tool-call, tool-result]` (or only
 * `[tool-result]` if the call was already open in `track.toolStates`) and mark it terminal
 * so any subsequent update for the same `callId` is deduplicated.
 */
export function mapAcpToolCall(
  update: AcpSessionUpdate,
  turnId: string,
  chunk: number,
  track: AcpToolTrack | undefined,
): ExecutorDelta[] {
  const explicitCallId = nonEmptyString(update.toolCallId);
  const callId = explicitCallId ?? `call-${chunk}`;
  const terminalStatus = isTerminalToolStatus(update.status) ? update.status : undefined;
  const terminal = terminalStatus !== undefined;
  if (
    terminal &&
    explicitCallId !== undefined &&
    track?.terminalToolCalls?.has(explicitCallId)
  ) {
    return [];
  }
  const previous = track?.toolStates?.get(callId);
  const hasUpdateMetadata =
    nonEmptyString(update.title) !== undefined ||
    nonEmptyString(update.kind) !== undefined ||
    (update.locations !== undefined && update.locations.length > 0);
  const title = nonEmptyString(update.title) ?? (terminal ? previous?.title : undefined);
  const toolKind = nonEmptyString(update.kind) ?? (terminal ? previous?.kind : undefined);
  const locations =
    update.locations && update.locations.length > 0
      ? update.locations
      : terminal
        ? previous?.locations
        : undefined;
  const toolName =
    nonEmptyString(update.name) ??
    (terminal && previous !== undefined
      ? nonEmptyString(track?.toolNames.get(callId))
      : undefined) ??
    title ??
    toolKind ??
    'tool';
  const input =
    update.rawInput ?? update.args ?? (terminal ? previous?.input : undefined) ?? {};
  const meta = {
    ...(title !== undefined && { title }),
    ...(toolKind !== undefined && { kind: toolKind }),
    ...(locations !== undefined && { locations }),
  };
  if (terminalStatus !== undefined) {
    if (track !== undefined) {
      track.lastKind = 'tool';
      track.toolNames.set(callId, toolName);
      markToolCallTerminal(track, callId, explicitCallId);
    }
    const resultDelta = buildToolResultDelta({
      turnId,
      kind: 'tool_call',
      callId,
      toolName,
      status: terminalStatus,
      output: update.rawOutput ?? update.content,
      provider:
        previous === undefined || hasUpdateMetadata
          ? buildToolProviderEnvelope(meta)
          : undefined,
    });
    if (previous !== undefined) return [resultDelta];
    return [
      buildToolCallDelta({
        turnId,
        kind: 'tool_call',
        callId,
        toolName,
        input,
        provider: buildToolProviderEnvelope(meta),
      }),
      resultDelta,
    ];
  }
  recordOpenToolCall(track, callId, explicitCallId, { toolName, input, ...meta });
  return [
    buildToolCallDelta({
      turnId,
      kind: 'tool_call',
      callId,
      toolName,
      input,
      provider: buildToolProviderEnvelope(meta),
    }),
  ];
}

/**
 * Map an ACP `tool_call_update` update into executor deltas, suppressing duplicate terminal or
 * stale non-terminal updates for any `callId` already settled on `track`.
 */
export function mapAcpToolCallUpdate(
  update: AcpSessionUpdate,
  turnId: string,
  chunk: number,
  track: AcpToolTrack | undefined,
): ExecutorDelta[] {
  const explicitCallId = nonEmptyString(update.toolCallId);
  const callId = explicitCallId ?? `call-${chunk}`;
  if (explicitCallId !== undefined && track?.terminalToolCalls?.has(explicitCallId)) {
    return [];
  }
  const previous = track?.toolStates?.get(callId);
  const title = nonEmptyString(update.title) ?? previous?.title;
  const toolKind = nonEmptyString(update.kind) ?? previous?.kind;
  const locations =
    update.locations && update.locations.length > 0
      ? update.locations
      : previous?.locations;
  const toolName =
    nonEmptyString(update.name) ??
    nonEmptyString(track?.toolNames.get(callId)) ??
    title ??
    toolKind ??
    'tool';
  const hasNewMetadata =
    nonEmptyString(update.title) !== undefined ||
    nonEmptyString(update.kind) !== undefined ||
    (update.locations !== undefined && update.locations.length > 0);
  const meta = {
    ...(title !== undefined && { title }),
    ...(toolKind !== undefined && { kind: toolKind }),
    ...(locations !== undefined && { locations }),
  };
  if (!isTerminalToolStatus(update.status)) {
    const hasInput = update.rawInput !== undefined || update.args !== undefined;
    if (!hasInput && !hasNewMetadata) return [];
    const input = update.rawInput ?? update.args ?? previous?.input ?? {};
    const status = nonEmptyString(update.status);
    recordOpenToolCall(track, callId, explicitCallId, { toolName, input, ...meta });
    return [
      buildToolCallDelta({
        turnId,
        kind: 'tool_call_update',
        callId,
        toolName,
        input,
        provider: buildToolProviderEnvelope({
          ...meta,
          ...(status !== undefined && { status }),
        }),
      }),
    ];
  }
  if (track !== undefined) {
    track.lastKind = 'tool';
    markToolCallTerminal(track, callId, explicitCallId);
  }
  return [
    buildToolResultDelta({
      turnId,
      kind: 'tool_call_update',
      callId,
      toolName,
      status: update.status,
      output: update.rawOutput ?? update.content,
      provider: hasNewMetadata ? buildToolProviderEnvelope(meta) : undefined,
    }),
  ];
}
