import type { Duplex } from 'node:stream';
import { z } from 'zod';
import { errnoOf } from '../internal/errno';
import { NativeCommandError } from './contract';

const MAX_GUARD_MESSAGE_BYTES = 4096;

const OwnerLossGuardMessageSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('started'), pid: z.number().int().positive() }),
  z.strictObject({
    kind: z.literal('unavailable'),
    message: z.string().min(1).max(1024),
    code: z.string().min(1).max(64).optional(),
  }),
]);

interface GuardedChild {
  readonly pid?: number;
  on(
    event: 'exit',
    listener: (code: number | null, signal: string | null) => void,
  ): unknown;
}

export type OwnerLossHandshake =
  | { readonly kind: 'started'; readonly pid: number }
  | { readonly kind: 'unavailable'; readonly message: string; readonly code?: string }
  | { readonly kind: 'missing'; readonly message: string; readonly cause?: unknown };

interface GuardRegistration {
  readonly control: Duplex;
  readonly handshake: Promise<OwnerLossHandshake>;
}

const guards = new WeakMap<object, GuardRegistration>();

/** Tear down a newly created guard group if its private control channel is unavailable. */
export function abortOwnerLossLaunch(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch (error) {
    if (errnoOf(error) !== 'ESRCH') throw error;
  }
}

function unavailable(message: string, cause?: unknown): NativeCommandError {
  return new NativeCommandError('COMMAND_UNAVAILABLE', 'Command could not start', {
    cause: cause ?? new Error(message),
  });
}

/** Bind one private inherited control socket to the guard process that owns it. */
export function attachOwnerLossControl(child: GuardedChild, control: Duplex): void {
  const settled = Promise.withResolvers<OwnerLossHandshake>();
  let complete = false;
  let bytes = 0;
  let text = '';
  const decoder = new TextDecoder();
  const ignoreSettledError = () => undefined;

  const finish = (outcome: OwnerLossHandshake) => {
    if (complete) return;
    complete = true;
    control.off('data', onData);
    control.off('end', onMissing);
    control.off('close', onMissing);
    control.off('error', onError);
    control.on('error', ignoreSettledError);
    control.once('close', () => control.off('error', ignoreSettledError));
    settled.resolve(outcome);
  };
  const onMissing = () =>
    finish({
      kind: 'missing',
      message: 'Owner-loss guard exited before the command started',
    });
  const onError = (cause: Error) =>
    finish({
      kind: 'missing',
      message: 'Owner-loss guard control failed',
      cause,
    });
  const onData = (chunk: Uint8Array) => {
    if (complete) return;
    bytes += chunk.byteLength;
    if (bytes > MAX_GUARD_MESSAGE_BYTES) {
      finish({
        kind: 'missing',
        message: 'Owner-loss guard response exceeded its finite bound',
      });
      return;
    }
    text += decoder.decode(chunk, { stream: true });
    const newline = text.indexOf('\n');
    if (newline < 0) return;
    try {
      const message = OwnerLossGuardMessageSchema.parse(
        JSON.parse(text.slice(0, newline)),
      );
      if (message.kind === 'started') finish({ kind: 'started', pid: message.pid });
      else
        finish({
          kind: 'unavailable',
          message: message.message,
          ...(message.code !== undefined ? { code: message.code } : {}),
        });
    } catch (cause) {
      finish({
        kind: 'missing',
        message: 'Owner-loss guard returned an invalid response',
        cause,
      });
    }
  };

  control.on('data', onData);
  control.once('end', onMissing);
  control.once('close', onMissing);
  control.once('error', onError);
  // Process exit can precede delivery of bytes already written to fd 3. Only the
  // control stream's end/close proves that its complete handshake has been read.
  guards.set(child, { control, handshake: settled.promise });
}

/** Preserve the guard registration when an inherited-stdio child gets its transport wrapper. */
export function transferOwnerLossControl(source: object, target: object): void {
  const registration = guards.get(source);
  if (registration !== undefined) guards.set(target, registration);
}

/** Close the caller's end of the private control channel so the guard can exit cleanly. */
export function closeOwnerLossControl(child: object): void {
  const registration = guards.get(child);
  if (registration !== undefined && !registration.control.destroyed) {
    registration.control.destroy();
  }
}

/** Read the structured handshake from a guarded child, or `undefined` if not guarded. */
export async function awaitOwnerLossHandshake(
  child: object,
): Promise<OwnerLossHandshake | undefined> {
  return await guards.get(child)?.handshake;
}

/**
 * The group leader and the command. An ordinary child is both and already started; a guard leads the
 * group of its command and first proves that the command exists.
 */
export async function awaitCommandStart(
  child: GuardedChild,
): Promise<{ readonly pid: number; readonly commandPid: number } | undefined> {
  const handshake = await awaitOwnerLossHandshake(child);
  let commandPid: number | undefined;
  if (handshake !== undefined) {
    if (handshake.kind === 'started') commandPid = handshake.pid;
    else if (handshake.kind === 'unavailable') {
      const cause = new Error(handshake.message);
      if (handshake.code !== undefined)
        Object.defineProperty(cause, 'code', { value: handshake.code });
      throw unavailable(handshake.message, cause);
    } else {
      throw unavailable(handshake.message, handshake.cause);
    }
  }
  const { pid } = child;
  return pid === undefined ? undefined : { pid, commandPid: commandPid ?? pid };
}
