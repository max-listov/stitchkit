import type { z } from 'zod';
import { abortReason, untilAborted } from '../internal/abort-race';
import { assertTimerMs } from '../internal/deadline';
import { transportResult } from '../internal/typed';
import type {
  DevicePresenceCapabilityKey,
  DevicePresenceCapabilityMap,
  DevicePresenceCapabilityResult,
  DevicePresenceCommandDelivery,
  DevicePresenceCommandRequest,
  DevicePresenceCommandResult,
} from '../realtime/device-presence-contract';
import { emitServerEvent, type PresenceRegistryState } from './device-presence-handlers';
import {
  commandError,
  getPresenceAuxIndex,
  pendingCommandKey,
  removePendingCommand,
  validateCommandLimits,
} from './device-presence-registry';

/**
 * Sender label a target device sees as `context.fromDeviceId` for a server-initiated command. It is
 * reserved: no device may announce it as its `deviceId`, trimmed or not.
 */
export const DEFAULT_SERVER_SENDER = 'server';

/** Input for `DevicePresenceServer.sendCommand`: one typed command from the server to one online device of an account. */
export interface DevicePresenceServerCommandInput<
  TCaps extends DevicePresenceCapabilityMap,
  K extends DevicePresenceCapabilityKey<TCaps>,
> {
  /** Account the target device must be online in; a device of another account is refused with `FORBIDDEN`. */
  readonly accountId: string;
  readonly targetDeviceId: string;
  readonly capability: K;
  readonly command: z.input<TCaps[K]['command']>;
  /** Wait for the device's result this long (default `commandTimeoutMs`); past it the result is `TIMEOUT`. */
  readonly timeoutMs?: number;
  /** Stop waiting: the promise rejects with `signal.reason` and the command leaves `pendingCommands`. */
  readonly signal?: AbortSignal;
  /** Sender label the target's handler sees as `context.fromDeviceId` (default `'server'`). */
  readonly from?: string;
}

/**
 * Route one command to an online device of `accountId` and register it as pending. `reply` receives
 * exactly one result: a refusal, the device's (schema-checked) result, `TIMEOUT` or `DEVICE_OFFLINE`.
 * Device-initiated and server-initiated commands share this path.
 */
export function dispatchPresenceCommand<TCaps extends DevicePresenceCapabilityMap, TData>(
  state: PresenceRegistryState<TCaps, TData>,
  accountId: string,
  request: DevicePresenceCommandRequest<TCaps>,
  fromDeviceId: string,
  reply: (result: DevicePresenceCommandResult) => void,
): void {
  const { commandId, targetDeviceId, capability } = request;
  const scopedKey = pendingCommandKey(accountId, commandId);
  const limitCheck = validateCommandLimits(state, accountId, scopedKey, request);
  if (!limitCheck.ok) {
    reply(limitCheck.error);
    return;
  }

  const aux = getPresenceAuxIndex(state);
  const targetRecord = state.devicesByAccount.get(accountId)?.get(targetDeviceId);
  if (!targetRecord) {
    const owners = aux.deviceOwners.get(targetDeviceId);
    const foreignOwner = owners !== undefined && owners.size > 0;
    reply(
      commandError(
        commandId,
        foreignOwner ? 'FORBIDDEN' : 'DEVICE_OFFLINE',
        foreignOwner
          ? 'Caller is not authorized to send commands to this device'
          : `Target device "${targetDeviceId}" is offline`,
      ),
    );
    return;
  }

  const targetSocket = state.sockets.get(targetRecord.socketId);
  if (!targetSocket || targetSocket.disconnected) {
    reply(
      commandError(
        commandId,
        'DEVICE_OFFLINE',
        `Target device "${targetDeviceId}" is offline`,
      ),
    );
    return;
  }

  if (!targetRecord.capabilities.includes(capability)) {
    reply(
      commandError(
        commandId,
        'UNSUPPORTED_CAPABILITY',
        `Target device "${targetDeviceId}" does not announce capability "${capability}"`,
      ),
    );
    return;
  }

  const timeoutMs = limitCheck.timeoutMs;
  let settled = false;
  const settle = (result: DevicePresenceCommandResult): void => {
    if (settled) return;
    settled = true;
    reply({ ...result, commandId });
  };

  const timer = setTimeout(() => {
    removePendingCommand(state, scopedKey);
    settle(
      commandError(
        commandId,
        'TIMEOUT',
        `Target device "${targetDeviceId}" did not respond within ${timeoutMs}ms`,
      ),
    );
  }, timeoutMs);
  timer.unref?.();

  state.pendingCommands.set(scopedKey, {
    accountId,
    commandId,
    capability,
    targetSocketId: targetSocket.socketId,
    timer,
    settle,
  });
  aux.pendingCountByAccount.set(
    accountId,
    (aux.pendingCountByAccount.get(accountId) ?? 0) + 1,
  );

  const delivery = transportResult<DevicePresenceCommandDelivery<TCaps>>({
    schemaVersion: 1,
    commandId,
    fromDeviceId,
    capability,
    command: request.command,
  });
  emitServerEvent(
    targetSocket.connection,
    state.contract.events.commandDeliver,
    delivery,
  );
}

/** Send one typed command from the server to an online device of `input.accountId` and wait for its result. */
export async function sendServerCommand<
  TCaps extends DevicePresenceCapabilityMap,
  K extends DevicePresenceCapabilityKey<TCaps>,
  TData,
>(
  state: PresenceRegistryState<TCaps, TData>,
  input: DevicePresenceServerCommandInput<TCaps, K>,
): Promise<DevicePresenceCommandResult<DevicePresenceCapabilityResult<TCaps, K>>> {
  const capDef = state.contract.capabilities[input.capability];
  if (!capDef) {
    throw new TypeError(`Unknown device presence capability "${input.capability}"`);
  }
  if (!input.accountId.trim()) {
    throw new TypeError('DevicePresenceServerCommandInput.accountId cannot be empty');
  }
  if (!input.targetDeviceId.trim()) {
    throw new TypeError(
      'DevicePresenceServerCommandInput.targetDeviceId cannot be empty',
    );
  }
  if (input.from !== undefined && !input.from.trim()) {
    throw new TypeError('DevicePresenceServerCommandInput.from cannot be empty');
  }
  if (input.timeoutMs !== undefined) {
    assertTimerMs('DevicePresenceServerCommandInput.timeoutMs', input.timeoutMs);
  }
  const command = capDef.command.parse(input.command);
  const { signal } = input;
  signal?.throwIfAborted();

  const commandId = crypto.randomUUID();
  if (state.unbound) {
    return commandError(commandId, 'DEVICE_OFFLINE', 'Device presence server is unbound');
  }

  const request = transportResult<DevicePresenceCommandRequest<TCaps>>({
    schemaVersion: 1,
    commandId,
    targetDeviceId: input.targetDeviceId,
    capability: input.capability,
    command,
    ...(input.timeoutMs !== undefined && { timeoutMs: input.timeoutMs }),
  });
  const scopedKey = pendingCommandKey(input.accountId, commandId);

  const reply = new Promise<DevicePresenceCommandResult>((resolve) => {
    dispatchPresenceCommand(
      state,
      input.accountId,
      request,
      input.from ?? DEFAULT_SERVER_SENDER,
      resolve,
    );
  });
  let result: DevicePresenceCommandResult;
  if (signal) {
    const outcome = await untilAborted(reply, signal);
    if (outcome.aborted) {
      // Stop waiting: the slot is freed and a late result from the device finds nothing to settle.
      const pending = removePendingCommand(state, scopedKey);
      if (pending) clearTimeout(pending.timer);
      throw abortReason(signal);
    }
    result = outcome.value;
  } else {
    result = await reply;
  }
  // The device's result was checked against the capability's `result` schema on arrival.
  return transportResult<
    DevicePresenceCommandResult<DevicePresenceCapabilityResult<TCaps, K>>
  >(result);
}
