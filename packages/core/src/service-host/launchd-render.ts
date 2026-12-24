import { z } from 'zod';
import {
  assertPlistXmlSafe,
  escapePlistXml,
  renderPlistDocument,
  renderPlistStringElement,
} from './plist-xml';
import { OCTAL_MODE_PATTERN } from './systemd-render-shared';

/** Failure classifications thrown by {@link LaunchdJobError}. */
export type LaunchdJobErrorCode =
  | 'INVALID_CONFIG'
  | 'INVALID_PLIST'
  | 'FOREIGN_FRAGMENT'
  | 'COMMAND_FAILED'
  | 'START_TIMEOUT'
  | 'PROGRAM_MISMATCH'
  | 'UNSTABLE_CANDIDATE';

/**
 * Structured error thrown by launchd plist rendering, validation, inspection,
 * and reload operations. Carries rollback evidence when a candidate rollout fails.
 */
export class LaunchdJobError extends Error {
  readonly code: LaunchdJobErrorCode;
  readonly rolledBack: boolean;
  readonly rollbackError: unknown;

  constructor(
    code: LaunchdJobErrorCode,
    message: string,
    options?: ErrorOptions & { rolledBack?: boolean; rollbackError?: unknown },
  ) {
    super(message, options);
    this.name = 'LaunchdJobError';
    this.code = code;
    this.rolledBack = options?.rolledBack ?? false;
    this.rollbackError = options?.rollbackError;
  }
}

/** Structured `KeepAlive` dictionary supported by macOS LaunchAgent plists. */
export const LaunchdKeepAliveSchema = z.strictObject({
  successfulExit: z.boolean().optional(),
  crashed: z.boolean().optional(),
  networkState: z.boolean().optional(),
});

/** Supported `LimitLoadToSessionType` values for macOS launchd plists. */
export const LaunchdSessionTypeSchema = z.enum([
  'Aqua',
  'Background',
  'LoginWindow',
  'StandardIO',
  'System',
]);

/** Maximum number of entries accepted in a `StartCalendarInterval` array. */
const MAX_LAUNCHD_CALENDAR_INTERVALS = 1_024;

/** Valid `LimitLoadToSessionType` session name. */
export type LaunchdSessionType = z.infer<typeof LaunchdSessionTypeSchema>;

/** Calendar specification dictionary accepted by `StartCalendarInterval` in `launchd.plist(5)`. */
export const LaunchdCalendarIntervalSchema = z.strictObject({
  /** Calendar month (`1`–`12`); omitted matches every month. */
  month: z.number().int().min(1).max(12).optional(),
  /** Day of month (`1`–`31`); omitted matches every day. */
  day: z.number().int().min(1).max(31).optional(),
  /** Day of week (`0`–`7`, where both `0` and `7` mean Sunday); omitted matches every weekday. */
  weekday: z.number().int().min(0).max(7).optional(),
  /** Hour of day (`0`–`23`); omitted matches every hour. */
  hour: z.number().int().min(0).max(23).optional(),
  /** Minute of hour (`0`–`59`); omitted matches every minute. */
  minute: z.number().int().min(0).max(59).optional(),
});

/** Valid `StartCalendarInterval` calendar schedule dictionary. */
export type LaunchdCalendarInterval = z.infer<typeof LaunchdCalendarIntervalSchema>;

function isValidIdentifierToken(value: string): boolean {
  return !value.includes('/') && !value.includes('\\') && !/\s/.test(value);
}

/** Zod schema for rendering a macOS LaunchAgent `.plist` XML document. */
export const LaunchdPlistConfigSchema = z
  .strictObject({
    label: z.string().min(1),
    programArguments: z.array(z.string()).min(1),
    environmentVariables: z.record(z.string(), z.string()).optional(),
    workingDirectory: z.string().min(1).optional(),
    keepAlive: z.union([z.boolean(), LaunchdKeepAliveSchema]).default(true),
    runAtLoad: z.boolean().default(true),
    standardOutPath: z.string().min(1).optional(),
    standardErrorPath: z.string().min(1).optional(),
    throttleInterval: z.number().int().nonnegative().optional(),
    /** Graceful shutdown grace period (`ExitTimeOut`, positive seconds before `SIGKILL`). */
    exitTimeoutSec: z.number().int().positive().optional(),
    /** Periodic run interval (`StartInterval`, positive seconds). */
    startInterval: z.number().int().positive().optional(),
    /** Calendar schedule (`StartCalendarInterval`, single dictionary or non-empty array). */
    startCalendarInterval: z
      .union([
        LaunchdCalendarIntervalSchema,
        z.array(LaunchdCalendarIntervalSchema).min(1).max(MAX_LAUNCHD_CALENDAR_INTERVALS),
      ])
      .optional(),
    /** The account a job of the `system` domain runs as (`UserName`); default root. */
    userName: z.string().min(1).optional(),
    /** Octal, as in `UMask` of systemd: `0077` closes new files to other accounts. */
    umask: z.string().regex(OCTAL_MODE_PATTERN).optional(),
    processType: z.enum(['Background', 'Standard', 'Adaptive', 'Interactive']).optional(),
    associatedBundleIdentifiers: z
      .union([z.string().min(1), z.array(z.string().min(1)).min(1)])
      .optional(),
    limitLoadToSessionType: LaunchdSessionTypeSchema.optional(),
  })
  .check((ctx) => {
    const value = ctx.value;
    if ((value.programArguments[0] ?? '').length === 0) {
      ctx.issues.push({
        code: 'custom',
        input: value.programArguments,
        path: ['programArguments', 0],
        message: 'programArguments[0] must be a non-empty executable path',
      });
    }
    if (!isValidIdentifierToken(value.label)) {
      ctx.issues.push({
        code: 'custom',
        input: value.label,
        path: ['label'],
        message: 'LaunchAgent label must not contain whitespace or path separators',
      });
    }
    const associated = value.associatedBundleIdentifiers;
    if (typeof associated === 'string') {
      if (!isValidIdentifierToken(associated)) {
        ctx.issues.push({
          code: 'custom',
          input: associated,
          path: ['associatedBundleIdentifiers'],
          message:
            'associatedBundleIdentifiers must not contain whitespace or path separators',
        });
      }
    } else if (Array.isArray(associated)) {
      for (let index = 0; index < associated.length; index += 1) {
        const entry = associated[index];
        if (entry !== undefined && !isValidIdentifierToken(entry)) {
          ctx.issues.push({
            code: 'custom',
            input: entry,
            path: ['associatedBundleIdentifiers', index],
            message:
              'associatedBundleIdentifiers entries must not contain whitespace or path separators',
          });
        }
      }
    }
  });

/** Input configuration accepted by {@link renderLaunchdPlist}. */
export type LaunchdPlistConfig = z.input<typeof LaunchdPlistConfigSchema>;

const configError = (message: string): Error =>
  new LaunchdJobError('INVALID_CONFIG', message);

/**
 * `launchctl print` shows arguments and environment values unescaped, so a line
 * break inside one reads as a property of the job — `\n\t}\n\tprogram = …` closes
 * the block and names another program. Such a value is refused; a multi-line
 * script goes to a file the job runs.
 */
function assertSingleLine(field: string, value: string): void {
  if (value.includes('\n'))
    throw configError(
      `${field} must not contain a line break: launchctl print shows it unescaped`,
    );
}

function xmlString(
  field: string,
  value: string,
  allowWhitespaceControls = false,
): string {
  return renderPlistStringElement(field, value, {
    allowWhitespaceControls,
    createError: configError,
  });
}

function renderCalendarIntervalDict(
  interval: LaunchdCalendarInterval,
  indent: string,
): string {
  const fields: ReadonlyArray<readonly [string, number | undefined]> = [
    ['Month', interval.month],
    ['Day', interval.day],
    ['Weekday', interval.weekday],
    ['Hour', interval.hour],
    ['Minute', interval.minute],
  ];
  const innerIndent = `${indent}  `;
  const lines: string[] = [];
  for (const [key, value] of fields) {
    if (value !== undefined) {
      lines.push(
        `${innerIndent}<key>${key}</key>\n${innerIndent}<integer>${value}</integer>`,
      );
    }
  }
  if (lines.length === 0) return `${indent}<dict/>`;
  return `${indent}<dict>\n${lines.join('\n')}\n${indent}</dict>`;
}

/**
 * Render a deterministic Apple XML 1.0 LaunchAgent `.plist` with strict XML
 * escaping (including `&#13;` for carriage return) and rejection of NUL /
 * invalid control characters and malformed environment variable keys.
 */
export function renderLaunchdPlist(config: LaunchdPlistConfig): string {
  const parsedResult = LaunchdPlistConfigSchema.safeParse(config);
  if (!parsedResult.success) {
    throw new LaunchdJobError(
      'INVALID_CONFIG',
      `Invalid launchd plist configuration: ${parsedResult.error.message}`,
      { cause: parsedResult.error },
    );
  }
  const parsed = parsedResult.data;
  const entries: string[] = [
    `    <key>Label</key>\n    ${xmlString('label', parsed.label)}`,
  ];

  if (parsed.associatedBundleIdentifiers !== undefined) {
    if (typeof parsed.associatedBundleIdentifiers === 'string') {
      entries.push(
        `    <key>AssociatedBundleIdentifiers</key>\n    ${xmlString('associatedBundleIdentifiers', parsed.associatedBundleIdentifiers)}`,
      );
    } else {
      const idLines = parsed.associatedBundleIdentifiers.map(
        (id, index) => `      ${xmlString(`associatedBundleIdentifiers[${index}]`, id)}`,
      );
      entries.push(
        `    <key>AssociatedBundleIdentifiers</key>\n    <array>\n${idLines.join('\n')}\n    </array>`,
      );
    }
  }

  const argLines = parsed.programArguments.map((arg, index) => {
    assertSingleLine(`programArguments[${index}]`, arg);
    return `      ${xmlString(`programArguments[${index}]`, arg, index > 0)}`;
  });
  entries.push(
    `    <key>ProgramArguments</key>\n    <array>\n${argLines.join('\n')}\n    </array>`,
  );

  if (parsed.workingDirectory !== undefined) {
    entries.push(
      `    <key>WorkingDirectory</key>\n    ${xmlString('workingDirectory', parsed.workingDirectory)}`,
    );
  }

  if (parsed.environmentVariables !== undefined) {
    const keys = Object.keys(parsed.environmentVariables).sort();
    if (keys.length > 0) {
      const envLines: string[] = [];
      for (const key of keys) {
        const value = parsed.environmentVariables[key];
        if (value === undefined) continue;
        if (key.length === 0 || key.includes('=')) {
          throw new LaunchdJobError(
            'INVALID_CONFIG',
            `Invalid launchd environment variable key: ${JSON.stringify(key)}`,
          );
        }
        assertPlistXmlSafe(`environmentVariables.${key}`, key, false, configError);
        envLines.push(`      <key>${escapePlistXml(key)}</key>`);
        assertSingleLine(`environmentVariables.${key}`, value);
        envLines.push(`      ${xmlString(`environmentVariables.${key}`, value, true)}`);
      }
      entries.push(
        `    <key>EnvironmentVariables</key>\n    <dict>\n${envLines.join('\n')}\n    </dict>`,
      );
    }
  }

  if (typeof parsed.keepAlive === 'boolean') {
    entries.push(
      `    <key>KeepAlive</key>\n    <${parsed.keepAlive ? 'true' : 'false'}/>`,
    );
  } else {
    const keepLines: string[] = [];
    if (parsed.keepAlive.successfulExit !== undefined) {
      keepLines.push(
        `      <key>SuccessfulExit</key>\n      <${parsed.keepAlive.successfulExit ? 'true' : 'false'}/>`,
      );
    }
    if (parsed.keepAlive.crashed !== undefined) {
      keepLines.push(
        `      <key>Crashed</key>\n      <${parsed.keepAlive.crashed ? 'true' : 'false'}/>`,
      );
    }
    if (parsed.keepAlive.networkState !== undefined) {
      keepLines.push(
        `      <key>NetworkState</key>\n      <${parsed.keepAlive.networkState ? 'true' : 'false'}/>`,
      );
    }
    entries.push(
      `    <key>KeepAlive</key>\n    <dict>\n${keepLines.join('\n')}\n    </dict>`,
    );
  }

  entries.push(`    <key>RunAtLoad</key>\n    <${parsed.runAtLoad ? 'true' : 'false'}/>`);

  if (parsed.standardOutPath !== undefined) {
    entries.push(
      `    <key>StandardOutPath</key>\n    ${xmlString('standardOutPath', parsed.standardOutPath)}`,
    );
  }
  if (parsed.standardErrorPath !== undefined) {
    entries.push(
      `    <key>StandardErrorPath</key>\n    ${xmlString('standardErrorPath', parsed.standardErrorPath)}`,
    );
  }
  if (parsed.throttleInterval !== undefined) {
    entries.push(
      `    <key>ThrottleInterval</key>\n    <integer>${parsed.throttleInterval}</integer>`,
    );
  }
  if (parsed.exitTimeoutSec !== undefined) {
    entries.push(
      `    <key>ExitTimeOut</key>\n    <integer>${parsed.exitTimeoutSec}</integer>`,
    );
  }
  if (parsed.startInterval !== undefined) {
    entries.push(
      `    <key>StartInterval</key>\n    <integer>${parsed.startInterval}</integer>`,
    );
  }
  if (parsed.startCalendarInterval !== undefined) {
    if (Array.isArray(parsed.startCalendarInterval)) {
      const dicts = parsed.startCalendarInterval
        .map((entry) => renderCalendarIntervalDict(entry, '      '))
        .join('\n');
      entries.push(
        `    <key>StartCalendarInterval</key>\n    <array>\n${dicts}\n    </array>`,
      );
    } else {
      entries.push(
        `    <key>StartCalendarInterval</key>\n${renderCalendarIntervalDict(parsed.startCalendarInterval, '    ')}`,
      );
    }
  }
  if (parsed.userName !== undefined) {
    entries.push(
      `    <key>UserName</key>\n    ${xmlString('userName', parsed.userName)}`,
    );
  }
  if (parsed.umask !== undefined) {
    // launchd reads a number as decimal, whatever it looks like.
    entries.push(
      `    <key>Umask</key>\n    <integer>${Number.parseInt(parsed.umask, 8)}</integer>`,
    );
  }
  if (parsed.processType !== undefined) {
    entries.push(
      `    <key>ProcessType</key>\n    ${xmlString('processType', parsed.processType)}`,
    );
  }
  if (parsed.limitLoadToSessionType !== undefined) {
    entries.push(
      `    <key>LimitLoadToSessionType</key>\n    ${xmlString('limitLoadToSessionType', parsed.limitLoadToSessionType)}`,
    );
  }

  return renderPlistDocument(entries);
}
