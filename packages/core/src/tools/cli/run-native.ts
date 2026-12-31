import type { ZodObject } from 'zod';
import type { CliCommandDefinition } from './command';
import { emitOptionsFor } from './format';
import { renderCommandHelp } from './help';
import { executeNativeCommand } from './native-execution';
import { prepareInvocation } from './prepare';
import { argumentRefusal, type CliLineRefusal, refuseCommandLine } from './refusal';
import { type CliRoute, type CliSession, renderCommandSchema } from './session';
import { openCliStep } from './steps';

/**
 * A command the application wrote itself. It never waits, downloads or needs the
 * managed surface, so it is answered before any identity is resolved.
 */
export async function runNativeCommand<
  TAuth,
  TContext extends Record<string, unknown>,
  TGlobals extends ZodObject,
>(
  session: CliSession<TAuth, TContext, TGlobals>,
  route: CliRoute<TGlobals>,
  command: string,
  native: CliCommandDefinition,
): Promise<void> {
  const { config, applicationOptions, nativeHelp } = session;
  const { stdout, stdoutWhileOpen, stderr, exit, readStdin } = session.io;
  const { commandTokens, separatedBefore, framework, helpRequested, globals } = route;
  const descriptor = nativeHelp.get(command);
  if (!descriptor) throw new Error('[stitchkit] native CLI descriptor invariant failed');
  if (helpRequested) {
    stdout(renderCommandHelp(config, command, descriptor, applicationOptions));
    return exit(0);
  }
  if (route.schemaRequested) {
    stdout(renderCommandSchema(command, descriptor));
    return exit(0);
  }
  const step = openCliStep(config, {
    operation: command,
    shown: native.shown,
    reads: native.effect && native.effect === 'read',
    isAct: !framework.dryRun && native.serves !== true,
  });
  const refuse = (refusal: CliLineRefusal): void => {
    step.refuse(refusal.reason ?? refusal.message);
    exit(
      refuseCommandLine(
        config,
        { stdout, stderr },
        { command, json: framework.json },
        refusal,
      ),
    );
  };
  const prepared = await prepareInvocation(
    command,
    commandTokens,
    separatedBefore,
    framework,
    descriptor,
    config,
    readStdin,
  );
  if (!prepared.ok) {
    return refuse(
      argumentRefusal(prepared.error, {
        app: config.name,
        applicationOptions,
        command,
        descriptor,
      }),
    );
  }
  const { toolArgs, options } = prepared;
  if (options.wait) {
    return refuse({
      message: `--wait is not configured for native command "${command}"`,
    });
  }
  if (options.waitTimeout !== undefined) {
    return refuse({ message: '--wait-timeout requires --wait' });
  }
  if (options.outputDir !== undefined) {
    return refuse({ message: '--output-dir is not configured for native commands' });
  }
  if (options.dryRun && native.dryRun === undefined) {
    stdout(`${JSON.stringify({ command, args: toolArgs }, null, 2)}\n`);
    return exit(0);
  }
  return exit(
    await executeNativeCommand(native, toolArgs, config.coerceJsonArgs ?? true, globals, {
      mode: 'terminal',
      options,
      writers: { stdout, stdoutWhileOpen, stderr },
      emit: {
        ...emitOptionsFor(config, options.json, command),
        repeatable: native.effect === 'read',
      },
      step,
    }),
  );
}
