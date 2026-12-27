import {
  createPress,
  DEFAULT_PROCESS_SIGNALS,
  defaultSignalSource,
  guardSignalCallback,
  reportSignalError,
} from '../../server/process-signal-common';
import type { ProcessSignalName, SignalSource } from '../../server/process-signals';
import type { McpStdioHandle } from './stdio';

/**
 * Which step of a signal-triggered shutdown failed: `prepare`, `close` or `complete`.
 */
export type StdioProcessSignalsErrorPhase = 'prepare' | 'close' | 'complete';

/** Why the server stops: the signal, or `closed` when the connection closed without one. */
export type StdioCloseReason = ProcessSignalName | 'closed';

/**
 * Options for `bindStdioProcessSignals`: which signals to catch (default SIGINT and SIGTERM)
 * and hooks around the close.
 */
export interface StdioProcessSignalsOptions {
  /** Defaults to `['SIGINT', 'SIGTERM']`; duplicates are ignored. */
  signals?: readonly ProcessSignalName[];
  signalSource?: SignalSource;
  /**
   * Stop your own work here. On a signal it runs before the transport closes; with `closed` the
   * client has already ended the connection. Failure is reported and close still runs.
   */
  onClose?: (reason: StdioCloseReason) => void | Promise<void>;
  /** Runs after the official stdio handle has closed. */
  onComplete?: () => void | Promise<void>;
  onError?: (phase: StdioProcessSignalsErrorPhase, error: unknown) => void;
  /** A later signal cannot force stdio close, so it always means escalation. */
  onRepeatedSignal?: (signal: ProcessSignalName) => void;
  /** Called when another listener prevents restoration of the default disposition. */
  onEscalationBlocked?: (signal: ProcessSignalName) => void;
}

/**
 * Handle returned by `bindStdioProcessSignals`: `promise` settles after close, `close()`
 * removes the signal listeners.
 */
export interface StdioProcessSignalsBinding {
  /**
   * Resolves after close, whether a signal or the client ended the server, or `undefined` when
   * an idle binding is removed.
   */
  readonly promise: Promise<void>;
  /** Remove listeners. Idempotent; does not cancel an already-running close. */
  close(): void;
}

/**
 * Anything with a `close()` method, such as the handle from `createStdioMcpServer`.
 */
export type StdioCloseTarget = Pick<McpStdioHandle, 'close'> &
  Partial<Pick<McpStdioHandle, 'closed'>>;

const bound = new WeakSet<StdioCloseTarget>();

/**
 * Bind process signals to one close-only stdio MCP handle, and end it the same way when the
 * client closes the connection.
 *
 * Unlike managed HTTP shutdown, stdio exposes no deadline or force method. A
 * later signal therefore removes this binding and restores the signal's default
 * disposition instead of pretending an AbortSignal can affect `close()`.
 */
export function bindStdioProcessSignals(
  handle: StdioCloseTarget,
  options: StdioProcessSignalsOptions = {},
): StdioProcessSignalsBinding {
  if (bound.has(handle)) {
    throw new Error(
      '[stitchkit] bindStdioProcessSignals: this stdio handle is already bound; close the first binding before creating another',
    );
  }
  bound.add(handle);

  const signals = [...new Set(options.signals ?? DEFAULT_PROCESS_SIGNALS)];
  const source = options.signalSource ?? defaultSignalSource;
  const handlers: [ProcessSignalName, () => void][] = [];
  let started = false;
  const press = createPress();
  let closed = false;

  let resolveChain: () => void = () => undefined;
  let rejectChain: (error: unknown) => void = () => undefined;
  const promise = new Promise<void>((resolve, reject) => {
    resolveChain = resolve;
    rejectChain = reject;
  });
  void promise.catch(() => undefined);

  const removeListeners = (): void => {
    if (closed) return;
    closed = true;
    for (const [signal, handler] of handlers) source.off(signal, handler);
    if (!started) bound.delete(handle);
  };

  const close = (): void => {
    const hadStarted = started;
    removeListeners();
    if (!hadStarted) resolveChain();
  };

  const run = async (reason: StdioCloseReason): Promise<void> => {
    try {
      await options.onClose?.(reason);
    } catch (error) {
      reportSignalError('prepare', error, options.onError);
    }

    try {
      await handle.close();
    } catch (error) {
      rejectChain(error);
      reportSignalError('close', error, options.onError);
      removeListeners();
      return;
    }

    resolveChain();
    try {
      await options.onComplete?.();
    } catch (error) {
      reportSignalError('complete', error, options.onError);
    } finally {
      removeListeners();
    }
  };

  const start = (reason: StdioCloseReason): void => {
    started = true;
    press.begin();
    void run(reason).catch((error) => reportSignalError('close', error, options.onError));
  };

  const onSignal = (signal: ProcessSignalName): void => {
    if (!started) {
      start(signal);
      return;
    }
    if (press.isRepeat()) return;

    removeListeners();
    guardSignalCallback(
      () => options.onRepeatedSignal?.(signal),
      'close',
      options.onError,
    );
    let restored = false;
    try {
      restored = source.raiseDefault(signal);
    } catch (error) {
      reportSignalError('close', error, options.onError);
    }
    if (!restored) {
      guardSignalCallback(
        () => options.onEscalationBlocked?.(signal),
        'close',
        options.onError,
      );
    }
  };

  for (const signal of signals) {
    const handler = () => onSignal(signal);
    handlers.push([signal, handler]);
    source.on(signal, handler);
  }
  void handle.closed?.then(() => {
    if (!started && !closed) start('closed');
  });

  return { promise, close };
}
