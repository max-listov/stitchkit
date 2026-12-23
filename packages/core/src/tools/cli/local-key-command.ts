/**
 * Native CLI command factory for requesting a scoped key from a local desktop
 * application over its Unix control socket and storing it into a `0600`
 * `CliProfileStore` without ever printing the secret to stdout. → ADR 0346.
 */
import { z } from 'zod';
import { createHttpClient } from '../../browser/http';
import { assertTimerMs } from '../../internal/deadline';
import { createUnixClientTransport } from '../../server/unix-client';
import {
  type CliCommandContext,
  type CliCommandDefinitionWithOutput,
  defineCliCommand,
} from './command';
import type { CliProfileStore } from './profile';

const DEFAULT_COMMAND_NAME = 'init-key';
const DEFAULT_INIT_KEY_PATH = '/v1/init-key';
// Exceeds the host's default 60 s consent timeout so the client does not cut off
// a human reading the native dialog before the host answers `408 INIT_TIMEOUT`.
const DEFAULT_CLIENT_TIMEOUT_MS = 90_000;

/** Output returned by {@link defineLocalKeyInitCommand} — never includes the issued secret. */
export const LocalKeyInitOutputSchema = z.strictObject({
  profile: z.string().min(1),
  path: z.string().min(1),
});

/** Validated output type of {@link defineLocalKeyInitCommand}. */
export type LocalKeyInitOutput = z.infer<typeof LocalKeyInitOutputSchema>;

/** Configuration for {@link defineLocalKeyInitCommand}. */
export interface LocalKeyInitCommandConfig<
  TInput extends z.ZodObject,
  TProfile,
  TResponse = unknown,
> {
  /** CLI command name. Default `'init-key'`. */
  readonly name?: string;
  /** CLI help description. */
  readonly description?: string;
  /** Command input schema (must include optional `profile` if per-call profile naming is desired). */
  readonly input: TInput;
  /** Resolve the Unix domain socket path for this invocation. */
  readonly socketPath: string | ((context: CliCommandContext<TInput>) => string);
  /** Endpoint path on the local Unix listener. Default `'/v1/init-key'`. */
  readonly path?: string;
  /**
   * Request and response-header timeout in ms (must exceed the host's
   * `consentTimeoutMs` so the client waits for human approval). Default `90000`.
   */
  readonly timeoutMs?: number;
  /** Profile store (`0700` dir / `0600` file) where the issued credential is written. */
  readonly profileStore: CliProfileStore<TProfile>;
  /** Default profile name when `profileName` is not supplied. Default `'default'`. */
  readonly defaultProfileName?: string;
  /** Derive the target profile name from command context. */
  readonly profileName?: (context: CliCommandContext<TInput>) => string;
  /** Build the JSON body posted to the local control socket. */
  readonly buildRequest: (context: CliCommandContext<TInput>) => Record<string, unknown>;
  /** Optional self-reported client headers (`verified: false` on the host) sent with the request. */
  readonly reporterHeaders?:
    | Record<string, string>
    | ((context: CliCommandContext<TInput>) => Record<string, string>);
  /** Validate/extract the profile record to persist from the host's JSON response. */
  readonly extractProfile: (
    response: TResponse,
    context: CliCommandContext<TInput>,
  ) => TProfile;
}

/**
 * Define a native CLI command that asks a local application over its Unix
 * control socket for a consent-gated key (with `retry: { limit: 0 }` and a
 * default 90 s timeout exceeding the 60 s host dialog) and saves the result in
 * a `0600` profile without printing the key to stdout.
 */
export function defineLocalKeyInitCommand<
  TInput extends z.ZodObject,
  TProfile,
  TResponse = unknown,
>(
  config: LocalKeyInitCommandConfig<TInput, TProfile, TResponse>,
): CliCommandDefinitionWithOutput<TInput, typeof LocalKeyInitOutputSchema> {
  assertTimerMs('defineLocalKeyInitCommand timeoutMs', config.timeoutMs);
  const endpointPath = config.path ?? DEFAULT_INIT_KEY_PATH;
  if (typeof endpointPath !== 'string' || !endpointPath.startsWith('/')) {
    throw new TypeError(
      '[stitchkit] defineLocalKeyInitCommand: path must start with "/"',
    );
  }
  const timeoutMs = config.timeoutMs ?? DEFAULT_CLIENT_TIMEOUT_MS;
  const defaultProfile = config.defaultProfileName ?? 'default';

  return defineCliCommand({
    name: config.name ?? DEFAULT_COMMAND_NAME,
    description:
      config.description ??
      'Request a scoped key from the local desktop application with native consent and store it in a 0600 profile',
    input: config.input,
    output: LocalKeyInitOutputSchema,
    handler: async (context) => {
      const socketPath =
        typeof config.socketPath === 'function'
          ? config.socketPath(context)
          : config.socketPath;
      const headers =
        typeof config.reporterHeaders === 'function'
          ? config.reporterHeaders(context)
          : config.reporterHeaders;
      const body = config.buildRequest(context);
      const profileName = config.profileName?.(context) ?? defaultProfile;

      const transport = createUnixClientTransport({
        socketPath,
        headersTimeoutMs: timeoutMs,
      });
      try {
        const http = createHttpClient({
          baseUrl: 'http://localhost',
          fetch: transport.fetch,
          timeout: timeoutMs,
          // Never retry a human consent dialog automatically.
          retry: { limit: 0 },
          ...(headers !== undefined && { headers }),
        });
        const response = await http.post<TResponse>(endpointPath, body);
        const profileValue = config.extractProfile(response, context);
        const writtenPath = config.profileStore.write(profileName, profileValue);
        return { profile: profileName, path: writtenPath };
      } finally {
        await transport.close();
      }
    },
  });
}
