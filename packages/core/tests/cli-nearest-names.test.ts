/** A refused name says which name was meant, or what the command requires. Nothing is corrected or run. */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import {
  CliArgumentError,
  type CliConfig,
  createCli,
  createCliInvoker,
  defineCliCommand,
  extractCliGlobalOptions,
  parseCliArgs,
  routeCliArgv,
  scanCliInvocation,
} from '../src/entrypoints/cli';
import { nearestNames } from '../src/tools/cli/nearest-name';
import { instanceOf, shaped } from './support/narrow';
import {
  ALL_OPERATION_ORIGINS,
  mountOperationOrigins,
  type OperationOrigin,
} from './support/operation-origins';
import { runCliSurface } from './support/operation-transports';

const input = z.object({
  channel: z.string(),
  topicId: z.number().optional(),
  limit: z.number().optional(),
  verbose: z.boolean().optional(),
});
const Refusal = z.strictObject({
  error: z.string(),
  retryable: z.literal(false),
  details: z.strictObject({
    message: z.string(),
    operation: z.string().optional(),
    didYouMean: z.array(z.string()).optional(),
    required: z.array(z.string()).optional(),
    call: z.string().optional(),
  }),
  _hint: z.string().optional(),
});
const refusalOf = (err: string) => {
  expect(err.trimEnd()).not.toContain('\n');
  return shaped(JSON.parse(err), Refusal);
};

let calls = 0;
beforeEach(() => {
  calls = 0;
});

const local = defineCliCommand({
  name: 'local',
  description: 'A command of the application itself',
  input,
  handler: () => {
    calls++;
  },
});

async function run(argv: string[], extra: Partial<CliConfig> = {}) {
  let out = '';
  let err = '';
  let code = -1;
  await createCli({
    name: 'ops',
    version: '1.0.0',
    commands: [local],
    access: { open: 'local-operator' },
    argv,
    stdout: (text) => {
      out += text;
    },
    stderr: (text) => {
      err += text;
    },
    exit: (value) => {
      code = value;
    },
    stdin: async () => null,
    ...extra,
  });
  return { out, err, code };
}

describe('which names are near', () => {
  const declared = ['channel', 'topicId', 'limit', 'output-dir', 'verbose', 'id'];
  test.each([
    ['topic', ['topicId']],
    ['topic_id', ['topicId']],
    ['TOPICID', ['topicId']],
    ['limt', ['limit']],
    ['limti', ['limit']],
    ['chanel', ['channel']],
    ['outputDir', ['output-dir']],
    ['verbos', ['verbose']],
  ])('%s means %p', (typed, meant) => {
    expect(nearestNames(typed, declared)).toEqual(meant);
  });

  test.each(['chat', 'x', 'message', 'token', 'identity', '', 'c'.repeat(65)])(
    'nothing is guessed for %p',
    (typed) => {
      expect(nearestNames(typed, declared)).toEqual([]);
    },
  );

  test('equally near names are all offered, three at most', () => {
    expect(nearestNames('item', ['items', 'item2', 'other'])).toEqual(['items', 'item2']);
    expect(nearestNames('item', ['itema', 'itemb', 'itemc', 'itemd'])).toHaveLength(3);
  });
});

describe('an unknown option', () => {
  let mounted: Awaited<ReturnType<typeof mountOperationOrigins>>;
  beforeAll(async () => {
    mounted = await mountOperationOrigins({
      serviceName: 'nearest',
      specs: [
        {
          name: 'served',
          description: 'One operation of every origin',
          input,
          handler: () => {
            calls++;
            return { ok: true };
          },
        },
      ],
    });
  });
  afterAll(async () => {
    await mounted.close();
  });

  test.each(ALL_OPERATION_ORIGINS)(
    'origin %s names the nearest, or what the command requires',
    async (origin: OperationOrigin) => {
      const surface = mounted.byOrigin.get(origin);
      if (!surface) throw new Error(`missing mounted origin ${origin}`);
      const command = surface.commandName('served');
      const call = `ops ${command} --channel <value>`;
      const next = `The whole call is "${call}". Run "ops ${command} --help" for its options.`;

      const near = await runCliSurface(surface, [command, 'x', '--topic', '5']);
      expect(near).toEqual({
        out: '',
        err: `Unknown option "--topic". Did you mean "--topicId"? ${next}\n`,
        code: 2,
      });
      const far = await runCliSurface(surface, [command, '--chat', '1']);
      expect(far).toEqual({
        out: '',
        err: `Unknown option "--chat". ${next}\n`,
        code: 2,
      });

      const record = await runCliSurface(surface, [
        command,
        '--topic',
        's3cret',
        '--json',
      ]);
      expect(record.code).toBe(2);
      expect(record.out).toBe('');
      expect(refusalOf(record.err)).toEqual({
        error: 'BAD_REQUEST',
        retryable: false,
        details: {
          message: 'Unknown option "--topic"',
          didYouMean: ['--topicId'],
          required: ['--channel'],
          call,
        },
        _hint: `Did you mean "--topicId"? ${next}`,
      });
      expect(calls).toBe(0);
    },
  );

  test('a command of the application itself answers the same', async () => {
    const { err, code } = await run(['local', '--chat', '1', '--json']);
    expect(code).toBe(2);
    expect(refusalOf(err).details).toEqual({
      message: 'Unknown option "--chat"',
      required: ['--channel'],
      call: 'ops local --channel <value>',
    });
    expect(calls).toBe(0);
  });

  test('options of the framework and of the application are known too', async () => {
    const globalOptions = z.object({ profile: z.string().optional() });
    expect((await run(['local', '--profil', 'a'], { globalOptions })).err).toContain(
      'Did you mean "--profile"?',
    );
    expect((await run(['local', '--dryrun'])).err).toContain('Did you mean "--dry-run"?');
    expect((await run(['local', '--no-verbos'])).err).toContain(
      'Did you mean "--no-verbose"?',
    );
  });

  test('a mistake in the first word of a path keeps the rest of it', async () => {
    const nested = defineCliCommand({
      name: 'nested',
      description: 'An object option',
      input: z.object({ filter: z.object({ status: z.string() }).optional() }),
      handler: () => {
        calls++;
      },
    });
    const answer = await run(['nested', '--filtr.status', 'open'], {
      commands: [nested],
    });
    expect(answer.err).toContain('Did you mean "--filter.status"?');
  });

  test('the call it shows is read by the parser once its places are filled', async () => {
    const places = z.object({
      channel: z.string(),
      force: z.boolean(),
      tags: z.array(z.string()),
      filter: z.object({ status: z.string() }),
      steps: z.array(z.object({ name: z.string() })),
      limit: z.number().optional(),
    });
    const command = defineCliCommand({
      name: 'places',
      description: 'Requires a value of every shape',
      input: places,
      handler: () => {
        calls++;
      },
    });
    const { err } = await run(['places', '--chat', '1', '--json'], {
      commands: [command],
    });
    const { call = '' } = refusalOf(err).details;
    expect(call).toBe(
      'ops places --channel <value> --force <true|false> --tags <value> --filter:=<JSON> --steps:=<JSON>',
    );
    const filled = call
      .replace('--filter:=<JSON>', '--filter:={"status":"open"}')
      .replace('--steps:=<JSON>', '--steps:=[{"name":"a"}]')
      .replaceAll('<value>', 'text')
      .replace('<true|false>', 'false');
    expect(
      places.parse(parseCliArgs(filled.split(' ').slice(2), places).toolArgs),
    ).toEqual({
      channel: 'text',
      force: false,
      tags: ['text'],
      filter: { status: 'open' },
      steps: [{ name: 'a' }],
    });
  });

  test('a command that requires nothing only shows its help', async () => {
    const free = defineCliCommand({
      name: 'free',
      description: 'Requires nothing',
      input: z.object({ limit: z.number().optional() }),
      handler: () => {
        calls++;
      },
    });
    expect((await run(['free', '--chat', '1'], { commands: [free] })).err).toBe(
      'Unknown option "--chat". Run "ops free --help" for its options.\n',
    );
  });

  test.each([
    [['--topic=s3cret']],
    [['--topic', 's3cret']],
    [['--topic:=["s3cret"]']],
    [['-z=s3cret']],
    [['-zs3cret']],
    [['--chat=s3cret']],
    [['--channel', 's3cret', '--chat', '1']],
  ])('the value of %p is never repeated', async (option) => {
    for (const json of [[], ['--json']]) {
      const { out, err, code } = await run(['local', ...option, ...json]);
      expect(code).toBe(2);
      expect(err).toContain('Unknown option');
      expect(out + err).not.toContain('s3cret');
    }
    // Written before the command, it is refused by another rule.
    expect((await run([...option, 'local'])).err).not.toContain('s3cret');
  });
});

describe('an unknown command', () => {
  test('names the nearest and the list, with the exit code of an unknown operation', async () => {
    expect(await run(['locl'])).toEqual({
      out: '',
      err: 'Unknown command "locl". Did you mean "local"? Run "ops --help" for the command list.\n',
      code: 4,
    });
    expect(await run(['zzz'])).toEqual({
      out: '',
      err: 'Unknown command "zzz". Run "ops --help" for the command list.\n',
      code: 4,
    });
    const { err, code } = await run(['locl', '--topic', 's3cret', '--json']);
    expect(code).toBe(4);
    expect(err).not.toContain('s3cret');
    expect(refusalOf(err)).toEqual({
      error: 'UNKNOWN_OPERATION',
      retryable: false,
      details: {
        message: 'Unknown command "locl"',
        operation: 'locl',
        didYouMean: ['local'],
      },
      _hint: 'Did you mean "local"? Run "ops --help" for the command list.',
    });
    expect(calls).toBe(0);
  });

  test('in process the answer names the nearest command that can be called there', async () => {
    const listed = defineCliCommand({
      name: 'listed',
      description: 'Returns a value',
      input: z.object({}),
      output: z.object({}),
      handler: () => ({}),
    });
    const invoker = await createCliInvoker({ name: 'ops', commands: [local, listed] });
    const near = await invoker.invoke('listd', {});
    expect(near).toMatchObject({
      ok: false,
      exitCode: 4,
      error: { code: 'UNKNOWN_OPERATION', hint: 'Did you mean "listed"?' },
    });
    // `local` prints for itself and is not callable here, so it is not offered.
    expect((await invoker.invoke('locl', {})).error?.hint).toBeUndefined();
  });
});

describe('every refusal of a line answers --json with a record', () => {
  test.each([
    [['local', '--limit', 'many'], '--limit expects a number'],
    [['local', '--wait'], '--wait is not configured'],
    [['local', '--wait-timeout', '5'], '--wait-timeout requires --wait'],
    [['local', '--output-dir', 'x'], '--output-dir is not configured'],
    [['--limit', '5', 'local'], 'put it after the command name'],
  ])('%p', async (argv, message) => {
    const text = await run(argv);
    expect(text.code).toBe(2);
    expect(text.err).toContain(message);
    const record = await run([...argv, '--json']);
    expect(record.code).toBe(2);
    expect(refusalOf(record.err).error).toBe('BAD_REQUEST');
    expect(refusalOf(record.err).details.message).toContain(message);
    expect(calls).toBe(0);
  });
});

describe('the parsers a program calls itself', () => {
  test('parseCliArgs says which option is unknown', () => {
    const refused = (argv: string[]) => {
      try {
        parseCliArgs(argv, input);
      } catch (error) {
        return instanceOf(error, CliArgumentError);
      }
      throw new Error('the line was not refused');
    };
    expect(refused(['--topic=s3cret']).unknownOption).toBe('topic');
    expect(refused(['-z=s3cret']).unknownOption).toBe('z');
    expect(refused(['--limit', 'many']).unknownOption).toBeUndefined();
  });

  test('the ones that only route leave a command option to its command', () => {
    const argv = ['local', '--topic', '5'];
    expect(scanCliInvocation(argv).error).toBeUndefined();
    expect(routeCliArgv(argv).commandArgv).toEqual(['--topic', '5']);
    expect(
      extractCliGlobalOptions(argv, z.object({ profile: z.string().optional() })).error,
    ).toBeUndefined();
  });
});
