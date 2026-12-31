import { join } from 'node:path';
import { ephemeralPort } from '../packages/create-stitchkit/template/scripts/free-ports';
import { stopProcessGroup } from './lane-processes';
import { ask, type Environment, launch } from './starter-stand';

/**
 * A new site as its author and its visitors meet it: created from the packed generator, opened
 * while it is edited, built, and given out as plain files. Then the form is added by its command,
 * and the same site runs as one process.
 *
 * What the projects check themselves (`bun run test`: every word is in the HTML, an inquiry is
 * stored once, its message goes out later) is not repeated here. This is what they cannot see:
 * the time to the first page, a file hosting that knows nothing of the site, and browsers.
 */

/** From the command that creates the site to its open page, on a machine with a warm cache. */
const FIRST_PAGE_LIMIT_MS = 60_000;
const PATIENCE_MS = 20_000;
export const HOME = 'What you do, in a few words';

/** People at the site. A machine without the browsers of the lane proves the rest. */
export interface SiteVisitors {
  readFiles(address: string): Promise<void>;
  /** Sends one inquiry from each browser, and tries the page whose server is missing. */
  writeInquiries(address: string, alone: string): Promise<void>;
  message: string;
  sent: number;
}

export function expectSame(what: string, actual: unknown, expected: unknown): void {
  if (!Bun.deepEquals(actual, expected))
    throw new Error(
      `${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
}

async function run(command: string[], cwd: string, env: Environment): Promise<string> {
  const { exitCode, output } = await ask(command, cwd, env);
  if (exitCode !== 0) throw new Error(`${command.join(' ')} failed\n${output}`);
  return output;
}

/** The page at an address, as soon as somebody answers there. */
async function pageAt(address: string): Promise<string> {
  const deadline = Date.now() + PATIENCE_MS;
  for (;;) {
    const answer = await fetch(address, { headers: { accept: 'text/html' } }).catch(
      () => undefined,
    );
    if (answer?.ok) return await answer.text();
    if (Date.now() > deadline) throw new Error(`${address} does not open`);
    await Bun.sleep(50);
  }
}

/** `bun run dev`: the address it prints has the finished page, not an empty one that fills later. */
async function proveDevelopment(site: string, env: Environment): Promise<void> {
  const started = launch('dev', site, env);
  try {
    const deadline = Date.now() + PATIENCE_MS;
    let address: string | undefined;
    while (!address) {
      address = /http:\/\/127\.0\.0\.1:\d+\//.exec(Bun.stripANSI(started.output()))?.[0];
      if (Date.now() > deadline) throw new Error(`No address\n${started.output()}`);
      await Bun.sleep(20);
    }
    const page = await pageAt(address);
    if (!page.includes(HOME)) throw new Error(`The page has no text\n${page}`);
  } finally {
    await stopProcessGroup(started.child);
    await started.heard;
  }
}

/** Gives out a folder and knows nothing else, like the simplest file hosting. */
function fileHosting(folder: string) {
  return Bun.serve({
    hostname: '127.0.0.1',
    // Not 0: a browser refuses some of the ports that the system gives out.
    port: ephemeralPort(),
    async fetch(request) {
      const { pathname } = new URL(request.url);
      const file = Bun.file(
        join(folder, pathname.endsWith('/') ? `${pathname}index.html` : pathname),
      );
      return (await file.exists())
        ? new Response(file)
        : new Response(Bun.file(join(folder, '404.html')), { status: 404 });
    },
  });
}

async function proveFiles(site: string, visitors?: SiteVisitors): Promise<void> {
  const hosting = fileHosting(join(site, 'dist'));
  try {
    const address = `http://127.0.0.1:${hosting.port}/`;
    if (!(await pageAt(address)).includes(HOME)) throw new Error('A file has no text');
    await visitors?.readFiles(address);
  } finally {
    await hosting.stop(true);
  }
}

/** The form over its own server, and the same page where that server is missing. */
async function proveForm(
  site: string,
  env: Environment,
  visitors?: SiteVisitors,
): Promise<void> {
  const port = String(ephemeralPort());
  const started = launch('start', site, { ...env, PORT: port });
  const hosting = fileHosting(join(site, 'dist'));
  try {
    const address = `http://127.0.0.1:${port}/`;
    await pageAt(address);
    if (!visitors) return;
    await visitors.writeInquiries(address, `http://127.0.0.1:${hosting.port}/`);
    const listed = await run(['bun', 'run', 'inquiries'], site, env);
    expectSame(
      'the inquiries that came',
      listed.split(visitors.message).length - 1,
      visitors.sent,
    );
  } catch (cause) {
    throw new Error(`The form failed\n${started.output()}`, { cause });
  } finally {
    await hosting.stop(true);
    await stopProcessGroup(started.child);
    await started.heard;
  }
}

async function proveChecks(site: string, env: Environment): Promise<void> {
  for (const script of ['check', 'lint', 'test', 'build'])
    await run(['bun', 'run', script], site, env);
}

export async function proveSite(input: {
  /** The command that creates projects. */
  generator: readonly string[];
  workspace: string;
  visitors?: SiteVisitors;
  env: Environment;
  /** StitchKit of the source tree; absent, the form runs on the published one. */
  stitchkit?: string;
}): Promise<{ firstPageMs: number }> {
  const { generator, workspace, visitors, stitchkit } = input;
  const site = join(workspace, 'generated-site');
  const env = { ...input.env, DATABASE_PATH: join(workspace, 'site.sqlite') };

  const started = performance.now();
  await run([...generator, site, '--template', 'site'], workspace, env);
  await proveDevelopment(site, env);
  const firstPageMs = Math.round(performance.now() - started);
  if (firstPageMs > FIRST_PAGE_LIMIT_MS)
    throw new Error(`The first page took ${firstPageMs} ms`);

  await proveChecks(site, env);
  if (await Bun.file(join(site, 'node_modules/stitchkit/package.json')).exists())
    throw new Error('A site without a form carries StitchKit');
  await proveFiles(site, visitors);

  await run([...generator, 'add', 'inquiries', site], workspace, env);
  if (stitchkit) await run(['bun', 'add', stitchkit], site, env);
  await run(['bun', 'x', 'biome', 'format', '--write', 'package.json'], site, env);
  await proveDevelopment(site, env);
  await proveChecks(site, env);
  await proveForm(site, env, visitors);
  return { firstPageMs };
}
