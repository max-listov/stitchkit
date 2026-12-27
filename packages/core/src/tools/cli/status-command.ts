/** What an installed program says of itself, before anybody signed in and without the network. */
import { z } from 'zod';
import {
  type ProductBriefStatus,
  ProductBriefStatusSchema,
  type ProductBuild,
  type ProductMcp,
  type ProductServer,
} from '../../products/release';
import { type CliCommandDefinitionWithOutput, defineCliCommand } from './command';
import { CliProfileError, type CliProfileStore } from './profile';

/** The address as anybody may see it: a password, a query and a fragment can hold a key. */
function publicUrl(address: string | undefined): string | null {
  if (address === undefined || !URL.canParse(address)) return null;
  const { origin, protocol, host, pathname } = new URL(address);
  const root = origin === 'null' ? `${protocol}//${host}` : origin;
  return `${root}${pathname === '/' ? '' : pathname}`;
}

/**
 * Why a profile cannot be used. The words of the error stay out: they have the path, with the name of
 * the owner, and a piece of the file when it is no JSON.
 */
function profileProblem(error: unknown): string {
  if (CliProfileError.is(error) && error.code === 'FORBIDDEN')
    return 'Other users of this machine can read the profile, so it is not used';
  return 'The profile cannot be read';
}

/** Where a profile keeps the address and the key. */
export interface ProfileServersConfig<TValue> {
  /** The address of the server in a profile. */
  readonly url: (value: TValue) => string | undefined;
  /** The key in a profile. It is looked at for being there and goes nowhere. */
  readonly key: (value: TValue) => string | undefined;
}

/**
 * The servers of a program that keeps profiles, for `status`. None, several without a chosen one and
 * one that is broken are answers here, not refusals.
 */
export function profileServers<TValue>(
  store: CliProfileStore<TValue>,
  { url, key }: ProfileServersConfig<TValue>,
): ProductServer[] {
  const names = store.list();
  const selected = store.getDefault() ?? (names.length === 1 ? names[0] : undefined);
  return names.map((name) => {
    const isSelected = name === selected;
    try {
      const value = store.read(name);
      return {
        name,
        url: publicUrl(url(value)),
        key: key(value) ? 'kept' : 'absent',
        selected: isSelected,
      };
    } catch (error) {
      return {
        name,
        url: null,
        key: 'unknown',
        selected: isSelected,
        problem: profileProblem(error),
      };
    }
  });
}

const InputSchema = z.object({
  brief: z
    .boolean()
    .optional()
    .describe('The status every program of this kind gives. This one has no longer one'),
});

/** What a program without a service knows of itself. */
export interface StatusCommandOptions {
  /** The id of the program: lowercase words joined by `-`. */
  readonly tool: string;
  /** The exact version of the installed files, without the commit or the date. */
  readonly version: string;
  readonly build?: ProductBuild;
  /** The servers it is set up for; `profileServers` reads them from a profile store. */
  readonly servers?: () => readonly ProductServer[] | Promise<readonly ProductServer[]>;
  /** Its MCP servers, each an address or a command. */
  readonly mcp?: (servers: readonly ProductServer[]) => readonly ProductMcp[];
}

function textOf(status: ProductBriefStatus): string {
  const { build, servers = [], mcp = [], problem } = status;
  const from = build
    ? ` (${[build.kind, build.commit?.slice(0, 12), build.at].filter(Boolean).join(', ')})`
    : '';
  const keys = { kept: 'key kept', absent: 'no key', unknown: 'key unknown' };
  return [
    `${status.tool} ${status.version}${from}`,
    ...servers.map((server) =>
      [
        `${server.selected ? '*' : ' '} ${server.name}: ${server.url ?? 'no address'}, ${keys[server.key]}`,
        ...(server.problem ? [server.problem] : []),
      ].join('. '),
    ),
    ...mcp.map(
      ({ name, at }) => `  MCP ${name}: ${'url' in at ? at.url : at.command.join(' ')}`,
    ),
    ...(problem ? [problem] : []),
  ].join('\n');
}

/**
 * `<program> status --brief --json` for a program without a background process: its version, its
 * build, its servers and its MCP. It exits with 0 in every state. A program that has a service answers
 * with its own `status` and puts the same fields beside `daemonState`.
 */
export function defineStatusCommand({
  tool,
  version,
  build,
  servers,
  mcp,
}: StatusCommandOptions): CliCommandDefinitionWithOutput<
  typeof InputSchema,
  typeof ProductBriefStatusSchema
> {
  const read = async (): Promise<ProductBriefStatus> => {
    let known: readonly ProductServer[] | undefined;
    let problem: string | undefined;
    try {
      known = await servers?.();
    } catch {
      // The reason of the error can hold a path or a piece of a file; it is not told.
      problem = 'The servers of this program cannot be read';
    }
    if (known?.length === 0) problem = 'No server is set up';
    else if (known && !known.some((server) => server.selected))
      problem = 'No server is chosen, so a command has to name one';
    return {
      tool,
      version,
      configured:
        servers === undefined || (known ?? []).some((server) => server.key === 'kept'),
      daemonState: 'not-applicable',
      update: null,
      ...(build && { build }),
      ...(known && { servers: [...known] }),
      ...(mcp && { mcp: [...mcp(known ?? [])] }),
      ...(problem !== undefined && { problem }),
    };
  };
  return defineCliCommand({
    name: 'status',
    description:
      'Show the installed version, the servers and whether a key for each is kept',
    input: InputSchema,
    output: ProductBriefStatusSchema,
    effect: 'read',
    handler: read,
    present: ({ result, options: { json } }) =>
      `${json ? JSON.stringify(result) : textOf(result)}\n`,
  });
}
