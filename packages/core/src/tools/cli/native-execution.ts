import type { ErrorCodeMapping } from '../../contract/error-mapping';
import type { ErrorHintFn } from '../execute-hooks';
import {
  applyToolErrorMapping,
  type ToolResult,
  toolErrorFromResult,
  toolResultFromError,
} from '../execute-result';
import { projectJsonSafe } from '../internal/json-projection';
import type { CliRunOptions } from './args';
import { CliArgumentError } from './argument-error';
import {
  type CliCommandDefinition,
  type CliCommandWriters,
  type CliResultPolicy,
  cliCommandResultPolicy,
  cliCommandReturnsResult,
  cliCommandSuccessExitCode,
  emitCliViewOrResult,
  executeCliCommand,
} from './command';
import { cliExitCode, type EmitOptions, type ExitCodeMap } from './format';
import { refuseCommandLine } from './refusal';
import type { CommandStep } from './steps';
import { assertViewColumns } from './view-columns';

const IN_PROCESS_RUN_OPTIONS: Readonly<CliRunOptions> = Object.freeze({
  json: false,
  wait: false,
  quiet: true,
  dryRun: false,
  help: false,
  schema: false,
});

export interface NativeTerminalExecution {
  mode: 'terminal';
  options: CliRunOptions;
  writers: CliCommandWriters;
  emit: EmitOptions & { repeatable: boolean };
  step: CommandStep;
}

export interface NativeInProcessExecution {
  mode: 'in-process';
  errorHint?: ErrorHintFn;
  exitCodes?: ExitCodeMap;
  errors?: ErrorCodeMapping;
}

export interface NativeInvocationOutcome {
  ok: boolean;
  exitCode: number;
  data?: unknown;
  error?: {
    code: string;
    message: string;
    details?: unknown;
    hint?: string;
    retryable?: boolean;
  };
  written?: { stdout?: string; stderr?: string };
}

/** Shape a `ToolResult` into an invocation result without writing to stdout/stderr. */
export function shapeCliInvocationResult(
  result: ToolResult,
  toolName: string,
  config: { errorHint?: ErrorHintFn; exitCodes?: ExitCodeMap; errors?: ErrorCodeMapping },
  policy?: CliResultPolicy<unknown>,
): NativeInvocationOutcome {
  if (!result.ok) {
    const mapped = applyToolErrorMapping(result, config.errors);
    const normalized = toolErrorFromResult(mapped);
    const hints: string[] = [];
    if (mapped.hint) hints.push(mapped.hint);
    const global = config.errorHint?.(toolName, mapped.code);
    if (global) hints.push(global);
    return {
      ok: false,
      exitCode: cliExitCode(mapped, config.exitCodes),
      error: {
        code: mapped.code,
        message: normalized.message,
        ...(mapped.details !== undefined && { details: mapped.details }),
        ...(hints.length > 0 && { hint: hints.join(' ') }),
        ...(mapped.retryable !== undefined && { retryable: mapped.retryable }),
      },
    };
  }
  const data = result.data === undefined ? undefined : projectJsonSafe(result.data).value;
  if (policy === undefined) return { ok: true, exitCode: 0, data };
  try {
    return {
      ok: true,
      exitCode: cliCommandSuccessExitCode(policy, result.data),
      data,
    };
  } catch (error) {
    return shapeCliInvocationResult(
      toolResultFromError(new Error('CLI result policy failed', { cause: error })),
      toolName,
      config,
    );
  }
}

/**
 * Single execution path for native CLI commands across terminal (`createCli`)
 * and in-process (`createCliInvoker`) callers.
 *
 * Terminal invocations validate view compatibility before running the handler:
 * a native command without `output` refuses view flags with exit code 2, and a
 * command with an unambiguous collection `output` checks requested columns first.
 */
export async function executeNativeCommand(
  definition: CliCommandDefinition,
  rawArgs: Record<string, unknown>,
  coerceJson: boolean,
  globals: Readonly<Record<string, unknown>>,
  target: NativeTerminalExecution,
): Promise<number>;
export async function executeNativeCommand(
  definition: CliCommandDefinition,
  rawArgs: Record<string, unknown>,
  coerceJson: boolean,
  globals: Readonly<Record<string, unknown>>,
  target: NativeInProcessExecution,
): Promise<NativeInvocationOutcome>;
export async function executeNativeCommand(
  definition: CliCommandDefinition,
  rawArgs: Record<string, unknown>,
  coerceJson: boolean,
  globals: Readonly<Record<string, unknown>>,
  target: NativeTerminalExecution | NativeInProcessExecution,
): Promise<number | NativeInvocationOutcome> {
  if (target.mode === 'terminal') {
    const refuse = (message: string, reason = message): number => {
      target.step.refuse(reason);
      return refuseCommandLine(
        target.emit,
        target.writers,
        { command: definition.name, json: target.options.json },
        { message },
      );
    };
    if (target.options.view !== undefined) {
      if (!cliCommandReturnsResult(definition)) {
        return refuse(
          `aggregate views do not apply to native command "${definition.name}" without an output schema`,
        );
      }
      try {
        assertViewColumns(target.options.view, definition.output);
      } catch (error) {
        if (!(error instanceof CliArgumentError)) throw error;
        return refuse(error.message, error.reason);
      }
    }
    target.step.start(rawArgs);
    const result = await executeCliCommand(
      definition,
      rawArgs,
      target.options,
      target.writers,
      coerceJson,
      globals,
    );
    const exitCode = emitCliViewOrResult(
      cliCommandResultPolicy(definition),
      result,
      target.options,
      target.writers,
      target.emit,
    );
    target.step.end(result, exitCode);
    return exitCode;
  }

  let out = '';
  let err = '';
  const result = await executeCliCommand(
    definition,
    rawArgs,
    IN_PROCESS_RUN_OPTIONS,
    {
      stdout: (text) => {
        out += text;
      },
      stdoutWhileOpen: (text) => {
        out += text;
        return true;
      },
      stderr: (text) => {
        err += text;
      },
    },
    coerceJson,
    globals,
  );
  const invocation = shapeCliInvocationResult(
    result,
    definition.name,
    target,
    cliCommandResultPolicy(definition),
  );
  if (out === '' && err === '') return invocation;
  return {
    ...invocation,
    written: { ...(out !== '' && { stdout: out }), ...(err !== '' && { stderr: err }) },
  };
}
