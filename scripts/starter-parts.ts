import { join } from 'node:path';
import { ephemeralPort } from '../packages/create-stitchkit/template/scripts/free-ports';
import { stopProcessGroup } from './lane-processes';
import { buildStarter } from './starter-build';
import {
  type Addresses,
  ask,
  type Environment,
  launch,
  printedAddresses,
} from './starter-stand';

/**
 * The ready parts of a project as a visitor and its owner meet them: over the web role of a
 * built application that runs.
 *
 * The receiver of the messages is away at first, because that is the case nobody tries by hand:
 * the inquiry has to be there, the owner has to see why nobody was told, and the message has to
 * go out by itself after a restart.
 */

/** The first StitchKit whose web role passes the address of a visitor on. */
const NEEDS = '0.152.0';

/** Whether the parts work on this version, or on the lowest one of a range. */
export function partsRunOn(target: string): boolean {
  return Bun.semver.order(target.replace(/^[^\d]*/, ''), NEEDS) >= 0;
}

const PASSWORD = 'a password of this check';
const PATIENCE_MS = 20_000;

function expectSame(what: string, actual: unknown, expected: unknown): void {
  if (!Bun.deepEquals(actual, expected))
    throw new Error(
      `${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
}

/** One browser behind one proxy, which writes the address it sees after what came with the request. */
function visitor(web: string, address: string) {
  let cookie = '';
  let forged = 0;
  return async (method: 'GET' | 'POST', path: string, body?: unknown) => {
    forged += 1;
    const answer = await fetch(`${web}/api/${path}`, {
      method,
      headers: {
        cookie,
        // The first address is the visitor's own invention, another one every time.
        'x-forwarded-for': `198.51.100.${forged}, ${address}`,
        ...(body !== undefined && { 'content-type': 'application/json', origin: web }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    cookie = answer.headers.get('set-cookie')?.split(';')[0] ?? cookie;
    const answered: unknown = await answer.json();
    return { status: answer.status, answered };
  };
}

const inquiry = {
  name: 'Ada',
  contact: 'ada@example.com',
  message: 'Two tables, please',
  key: 'the-key-of-this-try',
};

interface Listed {
  total: unknown;
  first: { message?: unknown; notice?: unknown; noticeError?: unknown };
}

function readList(answered: unknown): Listed {
  const items: unknown = Reflect.get(Object(answered), 'items');
  const first: unknown = Array.isArray(items) ? items[0] : undefined;
  return { total: Reflect.get(Object(answered), 'total'), first: Object(first) };
}

async function signedIn(web: string, address: string) {
  const owner = visitor(web, address);
  const { status } = await owner('POST', 'owner/session', { password: PASSWORD });
  expectSame('the password of the owner', status, 200);
  return owner;
}

/** Asks for the list until the message about the first inquiry is in this state. */
async function untilNotice(
  owner: Awaited<ReturnType<typeof signedIn>>,
  notice: string,
): Promise<Listed> {
  const deadline = Date.now() + PATIENCE_MS;
  for (;;) {
    const list = readList((await owner('GET', 'inquiries')).answered);
    if (list.first.notice === notice) return list;
    if (Date.now() > deadline)
      throw new Error(`The notice is not ${notice}: ${JSON.stringify(list)}`);
    await Bun.sleep(200);
  }
}

async function whileItRuns(
  generated: string,
  env: Environment,
  check: (addresses: Addresses) => Promise<void>,
): Promise<void> {
  const started = launch('start', generated, env);
  try {
    await check(await printedAddresses('start', started));
  } catch (cause) {
    throw new Error(`The parts failed\n${started.output()}`, { cause });
  } finally {
    await stopProcessGroup(started.child);
    await started.heard;
  }
}

async function proveVisitor(web: string): Promise<void> {
  const ada = visitor(web, '203.0.113.7');
  const refused = await ada('POST', 'inquiries', { ...inquiry, contact: '' });
  expectSame('an inquiry without a contact', refused.status, 400);
  expectSame('the list for a visitor', (await ada('GET', 'inquiries')).status, 401);
  // The second one is the same words again, after an answer that was lost.
  for (const _try of [1, 2]) {
    const sent = await ada('POST', 'inquiries', inquiry);
    expectSame('the answer to an inquiry', sent, {
      status: 200,
      answered: { received: true },
    });
  }
}

/** Five tries from one address, whatever it writes in front, and none taken from its neighbour. */
async function proveAddress(web: string): Promise<void> {
  const guesser = visitor(web, '203.0.113.66');
  const statuses: number[] = [];
  for (let guess = 0; guess < 6; guess += 1) {
    const { status } = await guesser('POST', 'owner/session', { password: 'a guess' });
    statuses.push(status);
  }
  expectSame('six guesses of one visitor', statuses, [401, 401, 401, 401, 401, 429]);
}

/** Needs a built project with the parts and an empty database. */
async function proveParts(input: {
  generated: string;
  env: Environment;
  /** The arguments of Playwright; absent on a machine without its browsers. */
  browser?: readonly string[];
}): Promise<void> {
  const { generated, browser } = input;
  const password = Bun.spawn(
    ['bun', 'run', '--silent', 'owner:password', '--stdin', '--print'],
    { cwd: generated, stdin: Buffer.from(PASSWORD), stdout: 'pipe', stderr: 'inherit' },
  );
  const line = (await new Response(password.stdout).text()).trim();
  const [name = '', hash = ''] = line.split('=');
  expectSame('the variable of the password', name, 'OWNER_PASSWORD_HASH');

  const received: { id: string | null; body: unknown }[] = [];
  const listen = (port: number) =>
    Bun.serve({
      hostname: '127.0.0.1',
      port,
      async fetch(request) {
        received.push({
          id: request.headers.get('idempotency-key'),
          body: await request.json(),
        });
        return new Response('ok');
      },
    });
  // A port that was free a moment ago: nobody answers there yet.
  const port = ephemeralPort();
  const env = {
    ...input.env,
    [name]: hash,
    TRUSTED_PROXIES: '1',
    NOTIFY_URL: `http://127.0.0.1:${port}/new-inquiry`,
  };

  await whileItRuns(generated, env, async ({ web }) => {
    await proveVisitor(web);
    await proveAddress(web);
    const owner = await signedIn(web, '203.0.113.8');
    const { total, first } = await untilNotice(owner, 'failing');
    expectSame('the inquiries of the owner', total, 1);
    expectSame('the message of the inquiry', first.message, inquiry.message);
    if (!first.noticeError) throw new Error('The owner does not see why it failed');
  });

  const receiver = listen(port);
  try {
    await whileItRuns(generated, env, async ({ web }) => {
      await untilNotice(await signedIn(web, '203.0.113.8'), 'sent');
      expectSame('the messages that arrived', received.length, 1);
      if (!browser) return;
      const specs = ['e2e/owner.spec.ts', 'e2e/inquiries.spec.ts'];
      const { exitCode, output } = await ask(
        ['bun', 'x', 'playwright', 'test', ...specs, ...browser],
        generated,
        { ...env, PLAYWRIGHT_BASE_URL: web },
      );
      if (exitCode !== 0) throw new Error(output);
    });
  } finally {
    await receiver.stop(true);
  }
}

/**
 * The parts added by their command to a project somebody already works on, with every check of
 * that project after it.
 */
export async function provePartsAdded(input: {
  generated: string;
  generator: string;
  env: Environment;
  browser?: readonly string[];
}): Promise<void> {
  const { generated, generator, env, browser } = input;
  const attempt = (command: string[]) => ask(command, generated, env);
  const run = async (command: string[]) => {
    const { exitCode, output } = await attempt(command);
    if (exitCode !== 0) throw new Error(`${command.join(' ')} failed\n${output}`);
    return output;
  };
  await run(['bun', generator, 'add', 'inquiries', generated]);
  const { scripts } = await Bun.file(join(generated, 'package.json')).json();
  if (scripts['db:deploy']) await run(['bun', 'run', 'db:deploy']);
  for (const script of ['check', 'lint', 'test']) await run(['bun', 'run', script]);
  const built = await buildStarter(() => attempt(['bun', 'run', 'build']), {
    caches: [join(generated, 'packages/frontend/.next')],
  });
  if (built.exitCode !== 0) throw new Error(`The build failed\n${built.output}`);
  await proveParts({ generated, env, ...(browser && { browser }) });
  console.log('The parts hold in a project that has a feature of its own');
}

if (import.meta.main) {
  const [generated] = Bun.argv.slice(2);
  if (!generated) throw new Error('Name the built project');
  const started = performance.now();
  await proveParts({ generated, env: Bun.env, browser: [] });
  console.log(`The parts work, ${Math.round((performance.now() - started) / 1000)} s`);
}
